-- Task 11A: privacy centre, account deletion, content takedowns and case-bound
-- moderator access. Client Data API access is denied for every table here; only
-- the service-mediated Edge API reads or writes them. All payload validation runs
-- before casts, locks that mutate state, or marketplace_idempotency_begin, so a
-- hostile body raises invalid_submission instead of raw SQL, and failures expose
-- codes only.

alter table public.jobs drop constraint if exists jobs_type_check;
alter table public.jobs add constraint jobs_type_check
  check (type in ('notification','retention_delete','storage_delete','privacy_export','account_finalize'));

alter table public.messages add column if not exists redacted_at timestamptz;
alter table public.messages add column if not exists redacted_by uuid
  references public.marketplace_users(id) on delete set null;
alter table public.messages add column if not exists redaction_reason text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('exports-private','exports-private',false,52428800,array['application/json'])
on conflict (id) do nothing;

create table if not exists public.privacy_exports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.marketplace_users(id) on delete restrict,
  status text not null default 'pending' check (status in ('pending','running','ready','failed','expired')),
  storage_path text,
  expires_at timestamptz,
  error_type text,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create unique index if not exists one_active_privacy_export on public.privacy_exports (user_id)
  where status in ('pending','running');

create table if not exists public.content_takedowns (
  id uuid primary key default gen_random_uuid(),
  subject_type text not null check (subject_type in ('profile','portfolio_item','brief','message','review')),
  subject_id uuid not null,
  action text not null check (action in ('hide','redact','restore')),
  previous_state jsonb not null default '{}'::jsonb,
  reason text not null check (char_length(reason) between 3 and 2000),
  created_by uuid not null references public.marketplace_users(id) on delete restrict,
  created_at timestamptz not null default now(),
  restored_at timestamptz,
  restored_by uuid references public.marketplace_users(id) on delete set null
);

create unique index if not exists one_active_content_takedown on public.content_takedowns (subject_type, subject_id)
  where restored_at is null;

create table if not exists public.moderator_message_access (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references public.moderation_cases(id) on delete restrict,
  request_id uuid not null references public.requests(id) on delete restrict,
  moderator_id uuid not null references public.marketplace_users(id) on delete restrict,
  scope text not null default 'message' check (scope in ('message','deliverable')),
  reason text not null check (char_length(reason) between 3 and 2000),
  created_by uuid not null references public.marketplace_users(id) on delete restrict,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check (expires_at > created_at and expires_at <= created_at + interval '24 hours')
);

create index if not exists message_access_lookup on public.moderator_message_access (moderator_id, request_id, expires_at);

alter table public.privacy_exports enable row level security;
alter table public.content_takedowns enable row level security;
alter table public.moderator_message_access enable row level security;

revoke all on public.privacy_exports, public.content_takedowns, public.moderator_message_access
  from public, anon, authenticated;
grant all on public.privacy_exports, public.content_takedowns, public.moderator_message_access to service_role;

-- ---------------------------------------------------------------------------
-- Payload validators
-- ---------------------------------------------------------------------------

create or replace function public.marketplace_validate_empty_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object'
    or exists (select 1 from jsonb_object_keys(p_payload) as keys(object_key)) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: This action accepts no payload fields';
  end if;
end;
$$;

create or replace function public.marketplace_validate_deletion_confirm_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Deletion payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) as keys(object_key);
  if v_keys is distinct from array['confirmation']
    or jsonb_typeof(p_payload->'confirmation') <> 'string'
    or char_length(p_payload->>'confirmation') not between 1 and 320 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Deletion confirmation is invalid';
  end if;
end;
$$;

create or replace function public.marketplace_validate_content_takedown_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_keys text[];
  v_type text;
  v_action text;
  v_subject text;
  v_reason text;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Takedown payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) as keys(object_key);
  if v_keys is distinct from array['action','reason','subjectId','subjectType']
    or jsonb_typeof(p_payload->'subjectType') <> 'string'
    or jsonb_typeof(p_payload->'subjectId') <> 'string'
    or jsonb_typeof(p_payload->'action') <> 'string'
    or jsonb_typeof(p_payload->'reason') <> 'string' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Takedown fields are invalid';
  end if;
  v_type := p_payload->>'subjectType';
  v_action := p_payload->>'action';
  v_subject := p_payload->>'subjectId';
  v_reason := public.marketplace_trim_text(p_payload->>'reason');
  if v_type not in ('profile','portfolio_item','brief','message','review')
    or v_action not in ('hide','restore','redact')
    or (v_action = 'redact' and v_type <> 'message')
    or (v_action <> 'redact' and v_type = 'message')
    or v_subject !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Takedown subject or action is invalid';
  end if;
  if char_length(v_reason) not between 3 and 2000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: A takedown reason of 3 to 2000 characters is required';
  end if;
end;
$$;

create or replace function public.marketplace_validate_message_grant_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_keys text[];
  v_minutes numeric;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Grant payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) as keys(object_key);
  if v_keys is distinct from array['caseId','expiresInMinutes','moderatorId','reason','scope']
    or jsonb_typeof(p_payload->'caseId') <> 'string'
    or jsonb_typeof(p_payload->'moderatorId') <> 'string'
    or jsonb_typeof(p_payload->'scope') <> 'string'
    or jsonb_typeof(p_payload->'reason') <> 'string' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Grant fields are invalid';
  end if;
  if (p_payload->>'caseId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or (p_payload->>'moderatorId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or (p_payload->>'scope') not in ('message','deliverable')
    or char_length(public.marketplace_trim_text(p_payload->>'reason')) not between 3 and 2000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Grant subject, scope, or reason is invalid';
  end if;
  -- The number check has to happen on the jsonb type: a string "60" would otherwise cast cleanly.
  if jsonb_typeof(p_payload->'expiresInMinutes') <> 'number' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Grant duration must be a number';
  end if;
  v_minutes := (p_payload->'expiresInMinutes')::numeric;
  if v_minutes <> trunc(v_minutes) or v_minutes not between 5 and 1440 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Grant duration must be 5 to 1440 minutes';
  end if;
end;
$$;

create or replace function public.marketplace_validate_message_grant_revoke_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Revoke payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) as keys(object_key);
  if v_keys is distinct from array['grantId','reason']
    or jsonb_typeof(p_payload->'grantId') <> 'string'
    or jsonb_typeof(p_payload->'reason') <> 'string'
    or (p_payload->>'grantId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or char_length(public.marketplace_trim_text(p_payload->>'reason')) not between 3 and 2000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Revoke fields are invalid';
  end if;
end;
$$;

create or replace function public.marketplace_validate_deletion_finalize_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Finalization payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) as keys(object_key);
  if v_keys is not null and v_keys is distinct from array['notBefore'] then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Finalization accepts only notBefore';
  end if;
  if jsonb_exists(p_payload, 'notBefore') and (jsonb_typeof(p_payload->'notBefore') <> 'string'
    or (p_payload->>'notBefore') !~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$') then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Finalization notBefore is invalid';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Member-facing privacy RPCs
-- ---------------------------------------------------------------------------

create or replace function public.marketplace_account_deletion_request(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_user public.marketplace_users%rowtype; v_export record;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_account_deletion_request');
  perform public.marketplace_validate_deletion_confirm_payload(p_payload);
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  select * into v_user from public.marketplace_users where id = p_actor for update;
  if not found or v_user.deletion_completed_at is not null then
    raise exception using errcode = 'P0001', message = 'account_unavailable: This account is closed';
  end if;
  -- Supabase stores auth.users.email lowercased, and every other email lookup in this file
  -- normalises, so the confirmation compares case-insensitively too: capitalising the address on the
  -- most irreversible action in the product must not be refused.
  if lower(btrim(p_payload->>'confirmation')) <> lower(v_user.email) then
    raise exception using errcode = 'P0001', message = 'confirmation_mismatch: Enter the email address on this account';
  end if;
  if exists (select 1 from public.requests where (sender_id = p_actor or recipient_user_id = p_actor)
    and status in ('sent','agreement_pending','active','submitted','disputed')) then
    raise exception using errcode = 'P0001', message = 'active_collaboration: Close every open collaboration before deleting the account';
  end if;
  if v_user.deletion_requested_at is null then
    update public.marketplace_users set deletion_requested_at = now(), sessions_revoked_at = now(), updated_at = now()
      where id = p_actor returning * into v_user;
    update public.talent_profiles set visibility = 'private', updated_at = now() where user_id = p_actor;
    update public.briefs set status = 'closed', updated_at = now() where owner_id = p_actor and status = 'published';
    update public.privacy_exports set status = 'expired', expires_at = now(), completed_at = now()
      where user_id = p_actor and status <> 'expired';
    for v_export in select storage_path from public.privacy_exports
      where user_id = p_actor and storage_path is not null loop
      perform public.marketplace_enqueue_job('storage_delete',
        jsonb_build_object('bucket','exports-private','path',v_export.storage_path),
        'storage_delete:exports-private:' || v_export.storage_path);
    end loop;
    perform public.marketplace_enqueue_job('account_finalize',
      jsonb_build_object('userId', p_actor, 'notBefore', v_user.deletion_requested_at + interval '7 days'),
      'account_finalize:' || p_actor::text || ':' || extract(epoch from v_user.deletion_requested_at)::text,
      v_user.deletion_requested_at + interval '7 days');
  end if;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'account.deletion_request', 'marketplace_user', p_actor::text, p_correlation_id);
  v_result := jsonb_build_object('status', 202, 'body', jsonb_build_object('ok', true,
    'deletionRequestedAt', v_user.deletion_requested_at, 'graceEndsAt', v_user.deletion_requested_at + interval '7 days'));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.marketplace_account_deletion_cancel(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_account_deletion_cancel');
  perform public.marketplace_validate_empty_payload(p_payload);
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  if not exists (select 1 from public.marketplace_users where id = p_actor and deletion_requested_at is not null
    and deletion_completed_at is null for update) then
    raise exception using errcode = 'P0001', message = 'not_found: No pending deletion was found';
  end if;
  if now() >= (select deletion_requested_at + interval '7 days' from public.marketplace_users where id = p_actor) then
    raise exception using errcode = 'P0001', message = 'deletion_grace: The cancellation window has ended';
  end if;
  update public.marketplace_users set deletion_requested_at = null, updated_at = now() where id = p_actor;
  update public.jobs set status = 'done', completed_at = now(), locked_at = null, lock_token = null, last_error = null
    where type = 'account_finalize' and status = 'pending' and payload->>'userId' = p_actor::text;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'account.deletion_cancel', 'marketplace_user', p_actor::text, p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.marketplace_privacy_export_request(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_export public.privacy_exports%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_privacy_export_request');
  perform public.marketplace_validate_empty_payload(p_payload);
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  if not exists (select 1 from public.marketplace_users where id = p_actor
    and deletion_completed_at is null and deletion_requested_at is null) then
    raise exception using errcode = 'P0001', message = 'account_unavailable: Export is unavailable once deletion starts';
  end if;
  insert into public.privacy_exports (user_id, storage_path)
    values (p_actor, p_actor::text || '/' || gen_random_uuid()::text || '.json') returning * into v_export;
  perform public.marketplace_enqueue_job('privacy_export', jsonb_build_object('exportId', v_export.id),
    'privacy_export:' || v_export.id::text);
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'privacy.export_request', 'privacy_export', v_export.id::text, p_correlation_id);
  v_result := jsonb_build_object('status', 202, 'body', jsonb_build_object('ok', true, 'export', to_jsonb(v_export)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when unique_violation then
  if sqlerrm like '%one_active_privacy_export%' then
    raise exception using errcode = 'P0001', message = 'export_pending: An export is already being prepared';
  end if;
  raise;
end;
$$;

-- ---------------------------------------------------------------------------
-- Moderator RPCs
-- ---------------------------------------------------------------------------

create or replace function public.marketplace_content_takedown(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
  v_type text;
  v_id uuid;
  v_action text;
  v_case public.content_takedowns%rowtype;
  v_previous jsonb;
  v_owner uuid;
  v_item public.portfolio_items%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_content_takedown');
  perform public.marketplace_validate_content_takedown_payload(p_payload);
  v_type := p_payload->>'subjectType';
  v_action := p_payload->>'action';
  v_id := (p_payload->>'subjectId')::uuid;
  perform public.marketplace_require_verified(p_actor);
  if not exists (select 1 from public.marketplace_users where id = p_actor and role in ('moderator','admin')) then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  select * into v_case from public.content_takedowns
    where subject_type = v_type and subject_id = v_id and restored_at is null for update;
  if v_action = 'restore' then
    if not found then raise exception using errcode = 'P0001', message = 'not_found: No active takedown was found'; end if;
    v_previous := v_case.previous_state;
    if v_type = 'profile' then
      select user_id into v_owner from public.talent_profiles where id = v_id;
      if not public.marketplace_is_verified(v_owner) or not exists (
        select 1 from public.portfolio_items i where i.profile_id = v_id and i.moderation_status = 'approved'
      ) then
        raise exception using errcode = 'P0001', message = 'profile_unavailable: The owner is no longer eligible for a public profile';
      end if;
      update public.talent_profiles set visibility = (v_previous->>'visibility')::public.profile_visibility, updated_at = now() where id = v_id;
    elsif v_type = 'portfolio_item' then
      select * into v_item from public.portfolio_items where id = v_id for update;
      if not found or not exists (
        select 1 from public.talent_profiles p where p.id = v_item.profile_id and public.marketplace_is_verified(p.user_id)
      ) then
        raise exception using errcode = 'P0001', message = 'profile_unavailable: The owner is no longer eligible for public work';
      end if;
      update public.portfolio_items set moderation_status = (v_previous->>'moderationStatus')::public.moderation_status, updated_at = now() where id = v_id;
    elsif v_type = 'brief' then
      select owner_id into v_owner from public.briefs where id = v_id;
      if not public.marketplace_is_verified(v_owner) then
        raise exception using errcode = 'P0001', message = 'profile_unavailable: The owner is no longer eligible to publish';
      end if;
      update public.briefs set status = (v_previous->>'status')::public.brief_status, updated_at = now() where id = v_id;
    elsif v_type = 'message' then
      select sender_id into v_owner from public.messages where id = v_id;
      -- Defence in depth, not the live gate: :132 pairs subjectType 'message' only with 'redact', so no
      -- caller reaches this branch today. If a lift path is ever added, a grace-window account must stay
      -- redacted like a completed one, because finalize is about to erase the text either way.
      if v_owner is null or exists (select 1 from public.marketplace_users where id = v_owner
        and (deletion_completed_at is not null or deletion_requested_at is not null)) then
        raise exception using errcode = 'P0001', message = 'account_unavailable: Deleted authors cannot be restored';
      end if;
      update public.messages set redacted_at = null, redacted_by = null, redaction_reason = null where id = v_id;
    elsif v_type = 'review' then
      select author_id into v_owner from public.reviews where id = v_id;
      if not public.marketplace_is_verified(v_owner) then
        raise exception using errcode = 'P0001', message = 'profile_unavailable: The author is no longer eligible for public reviews';
      end if;
      update public.reviews set status = (v_previous->>'status')::public.review_status, updated_at = now() where id = v_id;
    end if;
    update public.content_takedowns set restored_at = now(), restored_by = p_actor where id = v_case.id returning * into v_case;
  else
    if found then raise exception using errcode = 'P0001', message = 'already_hidden: This item is already under an active takedown'; end if;
    if v_type = 'profile' then
      select jsonb_build_object('visibility', visibility), user_id into v_previous, v_owner from public.talent_profiles where id = v_id for update;
      if not found then raise exception using errcode = 'P0001', message = 'not_found: The profile was not found'; end if;
      update public.talent_profiles set visibility = 'private', updated_at = now() where id = v_id;
    elsif v_type = 'portfolio_item' then
      select jsonb_build_object('moderationStatus', moderation_status), p.user_id into v_previous, v_owner
        from public.portfolio_items i join public.talent_profiles p on p.id = i.profile_id where i.id = v_id for update of i;
      if not found then raise exception using errcode = 'P0001', message = 'not_found: The portfolio item was not found'; end if;
      update public.portfolio_items set moderation_status = 'hidden', updated_at = now() where id = v_id;
    elsif v_type = 'brief' then
      select jsonb_build_object('status', status), owner_id into v_previous, v_owner from public.briefs where id = v_id for update;
      if not found then raise exception using errcode = 'P0001', message = 'not_found: The brief was not found'; end if;
      update public.briefs set status = 'closed', updated_at = now() where id = v_id;
    elsif v_type = 'message' then
      select '{}'::jsonb, sender_id into v_previous, v_owner from public.messages where id = v_id for update;
      if not found then raise exception using errcode = 'P0001', message = 'not_found: The message was not found'; end if;
      update public.messages set redacted_at = now(), redacted_by = p_actor, redaction_reason = p_payload->>'reason' where id = v_id;
    elsif v_type = 'review' then
      select jsonb_build_object('status', status), author_id into v_previous, v_owner from public.reviews where id = v_id for update;
      if not found then raise exception using errcode = 'P0001', message = 'not_found: The review was not found'; end if;
      update public.reviews set status = 'hidden', updated_at = now() where id = v_id;
    end if;
    insert into public.content_takedowns (subject_type, subject_id, action, previous_state, reason, created_by)
      values (v_type, v_id, case when v_type = 'message' then 'redact' else 'hide' end, v_previous, p_payload->>'reason', p_actor)
      returning * into v_case;
    if v_owner is not null then
      perform public.marketplace_enqueue_job('notification',
        jsonb_build_object('userId', v_owner, 'type', 'content_takedown', 'title', 'Content temporarily hidden',
          'body', 'A moderator restricted content under the marketplace rules.', 'link', '/talent/privacy'),
        'content_takedown:' || v_case.id::text);
    end if;
  end if;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'content.' || v_action, v_type, v_id::text, jsonb_build_object('reason', p_payload->>'reason'), p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'takedown', to_jsonb(v_case)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when unique_violation then
  if sqlerrm like '%one_active_content_takedown%' then
    raise exception using errcode = 'P0001', message = 'already_hidden: This item is already under an active takedown';
  end if;
  raise;
end;
$$;

create or replace function public.marketplace_message_grant(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
  v_grant public.moderator_message_access%rowtype;
  v_request public.requests%rowtype;
  v_case public.moderation_cases%rowtype;
  v_moderator uuid;
  v_user_id uuid;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_message_grant');
  perform public.marketplace_validate_message_grant_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  if not exists (select 1 from public.marketplace_users where id = p_actor and role = 'admin') then
    raise exception using errcode = 'P0001', message = 'forbidden: Administrator access is required';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  v_moderator := (p_payload->>'moderatorId')::uuid;
  select * into v_case from public.moderation_cases where id = (p_payload->>'caseId')::uuid for update;
  if not found or v_case.subject_type <> 'request' or v_case.status not in ('open','reviewing') then
    raise exception using errcode = 'P0001', message = 'not_found: An open request case is required';
  end if;
  select * into v_request from public.requests where id = v_case.subject_id for update;
  if not found or v_request.status <> 'disputed' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Access requires a disputed request';
  end if;
  if not exists (select 1 from public.marketplace_users where id = v_moderator
    and role in ('moderator','admin') and verification_status = 'approved' and adult_attested_at is not null
    and invited_at is not null and suspended_at is null and deletion_requested_at is null and deletion_completed_at is null) then
    raise exception using errcode = 'P0001', message = 'forbidden: The selected moderator is not eligible';
  end if;
  insert into public.moderator_message_access (case_id, request_id, moderator_id, scope, reason, created_by, expires_at)
    values (v_case.id, v_request.id, v_moderator, p_payload->>'scope', p_payload->>'reason', p_actor,
      now() + ((p_payload->'expiresInMinutes')::integer * interval '1 minute'))
    returning * into v_grant;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'message.grant', 'request', v_request.id::text,
      jsonb_build_object('expiresAt', v_grant.expires_at, 'reason', p_payload->>'reason'), p_correlation_id);
  for v_user_id in select unnest(array[v_request.sender_id, v_request.recipient_user_id]) loop
    perform public.marketplace_enqueue_job('notification',
      jsonb_build_object('userId', v_user_id, 'type', 'moderator_access', 'title', 'Moderator access notice',
        'body', 'A moderator received time-limited access to this conversation for case review.', 'link', '/talent/requests'),
      'message_grant:' || v_grant.id::text || ':' || v_user_id::text);
  end loop;
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'grant', to_jsonb(v_grant)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.marketplace_message_grant_revoke(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_grant public.moderator_message_access%rowtype; v_request public.requests%rowtype; v_user_id uuid;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_message_grant_revoke');
  perform public.marketplace_validate_message_grant_revoke_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  if not exists (select 1 from public.marketplace_users where id = p_actor and role = 'admin') then
    raise exception using errcode = 'P0001', message = 'forbidden: Administrator access is required';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  select * into v_grant from public.moderator_message_access where id = (p_payload->>'grantId')::uuid for update;
  if not found or v_grant.revoked_at is not null then
    raise exception using errcode = 'P0001', message = 'not_found: No active grant was found';
  end if;
  update public.moderator_message_access set revoked_at = now() where id = v_grant.id returning * into v_grant;
  select * into v_request from public.requests where id = v_grant.request_id;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'message.grant_revoke', 'request', v_request.id::text,
      jsonb_build_object('grantId', v_grant.id, 'reason', p_payload->>'reason'), p_correlation_id);
  for v_user_id in select unnest(array[v_request.sender_id, v_request.recipient_user_id]) loop
    perform public.marketplace_enqueue_job('notification',
      jsonb_build_object('userId', v_user_id, 'type', 'moderator_access', 'title', 'Moderator access ended',
        'body', 'Time-limited moderator access to this collaboration has ended.', 'link', '/talent/requests'),
      'message_grant_revoke:' || v_grant.id::text || ':' || v_user_id::text);
  end loop;
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'grant', to_jsonb(v_grant)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- Worker-only finalization
-- ---------------------------------------------------------------------------

create or replace function public.marketplace_expire_privacy_exports()
returns integer language plpgsql security definer set search_path = '' as $$
declare v_export public.privacy_exports%rowtype; v_count integer := 0;
begin
  for v_export in select * from public.privacy_exports where status = 'ready' and expires_at <= now() for update loop
    update public.privacy_exports set status = 'expired' where id = v_export.id;
    if v_export.storage_path is not null then
      perform public.marketplace_enqueue_job('storage_delete',
        jsonb_build_object('bucket','exports-private','path',v_export.storage_path),
        'storage_delete:exports-private:' || v_export.storage_path);
    end if;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

create or replace function public.marketplace_account_deletion_finalize(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
  v_user public.marketplace_users%rowtype;
  v_grant public.media_upload_grants%rowtype;
  v_export public.privacy_exports%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_account_deletion_finalize');
  perform public.marketplace_validate_deletion_finalize_payload(p_payload);
  select * into v_user from public.marketplace_users where id = p_actor for update;
  if not found then
    return jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'skipped', true));
  end if;
  if v_user.deletion_completed_at is not null then
    return jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true,
      'completedAt', v_user.deletion_completed_at, 'authBanRequired', true));
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  if v_user.deletion_requested_at is null then
    v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'skipped', true));
    perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
    return v_result;
  end if;
  if jsonb_typeof(p_payload->'notBefore') = 'string' and now() < (p_payload->>'notBefore')::timestamptz then
    raise exception using errcode = 'P0001', message = 'deletion_grace: The cancellation window has not ended';
  end if;
  if v_user.deletion_requested_at > now() - interval '7 days' then
    raise exception using errcode = 'P0001', message = 'deletion_grace: The cancellation window has not ended';
  end if;
  if exists (select 1 from public.requests where (sender_id = p_actor or recipient_user_id = p_actor)
    and status in ('sent','agreement_pending','active','submitted','disputed')) then
    raise exception using errcode = 'P0001', message = 'active_collaboration: An open collaboration blocks finalization';
  end if;
  delete from public.access_requests where lower(email) = lower(v_user.email);
  delete from public.invitations where accepted_by = p_actor or lower(email) = lower(v_user.email);
  delete from public.notifications where user_id = p_actor;
  update public.jobs set payload = jsonb_build_object('userId', p_actor, 'type', 'deleted_account',
    'title', 'Account deleted', 'body', 'This account was deleted by its owner.', 'link', '/talent')
    where type = 'notification' and payload->>'userId' = p_actor::text;
  update public.jobs set status = 'done', completed_at = now(), locked_at = null, lock_token = null, last_error = null
    where status = 'pending' and type in ('privacy_export','account_finalize') and payload->>'userId' = p_actor::text;
  update public.audit_events set metadata = '{}'::jsonb where actor_id = p_actor;
  update public.marketplace_users set email = 'deleted-' || id::text || '@invalid.takeok', role = 'member',
    verification_status = 'rejected', adult_attested_at = null, adult_policy_version = null, invited_at = null,
    deletion_completed_at = now(), sessions_revoked_at = now(), updated_at = now() where id = p_actor;
  update public.talent_profiles set slug = 'deleted-' || id::text, headline = 'Former member',
    bio = 'This profile was deleted by its owner.', city = 'Withheld', languages = array['Withheld'],
    -- talent_profiles.collaboration_modes is an enum array, so the replacement value needs an
    -- explicit element cast; an uncast text[] array is rejected at assignment (42804).
    collaboration_modes = array['skill_exchange']::public.collaboration_mode[], availability = 'Not accepting work',
    availability_status = 'unavailable', visibility = 'private', updated_at = now() where user_id = p_actor;
  delete from public.profile_roles p using public.talent_profiles t where t.id = p.profile_id and t.user_id = p_actor;
  delete from public.profile_skills p using public.talent_profiles t where t.id = p.profile_id and t.user_id = p_actor;
  update public.portfolio_items i set title = 'Deleted portfolio item', description = '',
    external_url = case when i.kind = 'link' then 'https://invalid.takeok/deleted' else null end,
    moderation_status = 'rejected', updated_at = now()
    from public.talent_profiles p where p.id = i.profile_id and p.user_id = p_actor;
  update public.verification_cases set storage_path = null, rejection_reason = null, updated_at = now() where user_id = p_actor;
  update public.briefs set title = 'Deleted brief', description = 'This brief was removed by its owner.',
    deliverables = 'Withheld', acceptance_criteria = 'Withheld', usage_rights = 'Withheld', attribution = 'Withheld',
    cancellation_terms = 'Withheld', reciprocal_deliverable = case when collaboration_mode = 'barter' then 'Withheld' else null end,
    payment_channel = case when collaboration_mode = 'paid' then 'Withheld' else null end,
    budget_min = null, budget_max = null, currency = null, deadline = '1970-01-01'::date,
    city = 'Withheld', languages = array['Withheld'], status = 'closed', visibility = 'invite_only', updated_at = now()
    where owner_id = p_actor;
  update public.agreements a set terms = jsonb_build_object('deleted', true, 'notice', 'Terms removed by account owner')
    from public.requests r where r.id = a.request_id and (r.sender_id = p_actor or r.recipient_user_id = p_actor);
  update public.messages set body = '[Deleted by account owner]' where sender_id = p_actor;
  update public.submissions s set note = '[Deleted by account owner]'
    from public.requests r where r.id = s.request_id and s.created_by = p_actor;
  update public.submission_files f set filename = 'deleted-file'
    from public.submissions s where f.submission_id = s.id and s.created_by = p_actor;
  update public.reviews set comment = '[Deleted by account owner]', updated_at = now() where author_id = p_actor;
  update public.review_versions v set comment = '[Deleted by account owner]'
    from public.reviews r where r.id = v.review_id and r.author_id = p_actor;
  update public.review_corrections set proposed_comment = '[Deleted by account owner]', reason = null where requested_by = p_actor;
  update public.moderation_cases set reason = 'Deleted report', details = '', resolution = null where reporter_id = p_actor;
  -- previous_state is deliberately not scrubbed. It holds only the enum snapshot the restore path casts
  -- back (:400-419, consumed at :364/:372/:378/:394), never moderator free text, so clearing it protects
  -- no personal data while making any takedown this moderator created un-liftable: an empty object casts
  -- to NULL, the target column is not null, and the raise surfaces as a 500 database_error. The reason
  -- text is the only personal content on the row.
  update public.content_takedowns set reason = 'Deleted account' where created_by = p_actor;
  update public.privacy_exports set status = 'expired', expires_at = now() where user_id = p_actor;
  for v_export in select * from public.privacy_exports where user_id = p_actor and storage_path is not null loop
    perform public.marketplace_enqueue_job('storage_delete',
      jsonb_build_object('bucket', 'exports-private', 'path', v_export.storage_path),
      'storage_delete:exports-private:' || v_export.storage_path);
  end loop;
  for v_grant in select * from public.media_upload_grants where user_id = p_actor loop
    perform public.marketplace_enqueue_job('storage_delete',
      jsonb_build_object('bucket', v_grant.bucket, 'path', v_grant.path), 'storage_delete:' || v_grant.bucket || ':' || v_grant.path);
  end loop;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'account.deletion_complete', 'marketplace_user', p_actor::text, p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true,
    'completedAt', now(), 'authBanRequired', true));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  delete from public.idempotency_keys where actor_id = p_actor;
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- Function grants: callable only by the service role behind the Edge API
-- ---------------------------------------------------------------------------

revoke all on function public.marketplace_validate_empty_payload(jsonb),
  public.marketplace_validate_deletion_confirm_payload(jsonb),
  public.marketplace_validate_content_takedown_payload(jsonb),
  public.marketplace_validate_message_grant_payload(jsonb),
  public.marketplace_validate_message_grant_revoke_payload(jsonb),
  public.marketplace_validate_deletion_finalize_payload(jsonb),
  public.marketplace_account_deletion_request(uuid,text,text,text,jsonb,text),
  public.marketplace_account_deletion_cancel(uuid,text,text,text,jsonb,text),
  public.marketplace_privacy_export_request(uuid,text,text,text,jsonb,text),
  public.marketplace_content_takedown(uuid,text,text,text,jsonb,text),
  public.marketplace_message_grant(uuid,text,text,text,jsonb,text),
  public.marketplace_message_grant_revoke(uuid,text,text,text,jsonb,text),
  public.marketplace_account_deletion_finalize(uuid,text,text,text,jsonb,text),
  public.marketplace_expire_privacy_exports()
  from public, anon, authenticated;

grant execute on function public.marketplace_validate_empty_payload(jsonb),
  public.marketplace_validate_deletion_confirm_payload(jsonb),
  public.marketplace_validate_content_takedown_payload(jsonb),
  public.marketplace_validate_message_grant_payload(jsonb),
  public.marketplace_validate_message_grant_revoke_payload(jsonb),
  public.marketplace_validate_deletion_finalize_payload(jsonb),
  public.marketplace_account_deletion_request(uuid,text,text,text,jsonb,text),
  public.marketplace_account_deletion_cancel(uuid,text,text,text,jsonb,text),
  public.marketplace_privacy_export_request(uuid,text,text,text,jsonb,text),
  public.marketplace_content_takedown(uuid,text,text,text,jsonb,text),
  public.marketplace_message_grant(uuid,text,text,text,jsonb,text),
  public.marketplace_message_grant_revoke(uuid,text,text,text,jsonb,text),
  public.marketplace_account_deletion_finalize(uuid,text,text,text,jsonb,text),
  public.marketplace_expire_privacy_exports()
  to service_role;
