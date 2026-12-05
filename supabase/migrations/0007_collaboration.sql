-- Task 9: participant-only collaboration. Client Data API access is denied;
-- the service-mediated API enforces current eligibility and lifecycle state.

create type public.request_status as enum ('sent','agreement_pending','active','submitted','completed','declined','withdrawn','cancelled','disputed');
revoke usage on type public.request_status from public, anon, authenticated;
grant usage on type public.request_status to service_role;

create table public.requests (
  id uuid primary key default gen_random_uuid(),
  brief_id uuid not null references public.briefs(id) on delete restrict,
  sender_id uuid not null references public.marketplace_users(id) on delete restrict,
  recipient_user_id uuid not null references public.marketplace_users(id) on delete restrict,
  status public.request_status not null default 'sent',
  disputed_from public.request_status check (disputed_from is null or disputed_from in ('active','submitted')),
  cancellation_requested_by uuid references public.marketplace_users(id) on delete set null,
  completion_confirmed_by uuid references public.marketplace_users(id) on delete set null,
  version integer not null default 1 check (version between 1 and 2147483647),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (sender_id <> recipient_user_id),
  check (cancellation_requested_by is null or cancellation_requested_by in (sender_id, recipient_user_id)),
  check (completion_confirmed_by is null or completion_confirmed_by in (sender_id, recipient_user_id)),
  check ((status = 'disputed') = (disputed_from is not null)),
  check (status <> 'active' or cancellation_requested_by is null or cancellation_requested_by in (sender_id, recipient_user_id)),
  check (status not in ('sent','agreement_pending','declined','withdrawn','cancelled','disputed') or cancellation_requested_by is null)
);
create unique index one_open_request_per_pair on public.requests (brief_id, recipient_user_id)
  where status in ('sent','agreement_pending','active','submitted','disputed');

create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique references public.requests(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  sender_id uuid not null references public.marketplace_users(id) on delete restrict,
  client_message_id uuid not null,
  body text not null check (char_length(body) between 1 and 4000 and body = public.marketplace_trim_text(body)),
  created_at timestamptz not null default now(),
  unique (conversation_id, sender_id, client_message_id)
);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.marketplace_users(id) on delete cascade,
  type text not null check (char_length(type) between 1 and 80),
  title text not null check (char_length(title) between 1 and 160),
  body text not null check (char_length(body) between 1 and 500),
  link text not null check (link ~ '^/talent/requests/[0-9a-fA-F-]+$'),
  read_at timestamptz,
  created_at timestamptz not null default now(),
  dedupe_key text not null unique check (char_length(dedupe_key) between 1 and 300)
);

alter table public.requests enable row level security;
alter table public.conversations enable row level security;
alter table public.messages enable row level security;
alter table public.notifications enable row level security;
revoke all on public.requests, public.conversations, public.messages from public, anon, authenticated;
grant all on public.requests, public.conversations, public.messages to service_role;
revoke all on public.notifications from public, anon, authenticated;
grant select on public.notifications to authenticated;
grant all on public.notifications to service_role;
create policy "active users read own notifications" on public.notifications
  for select to authenticated
  using (user_id = (select auth.uid()) and (select public.marketplace_current_user_can_enter()));

create index requests_inbox_idx on public.requests (sender_id, status, updated_at desc, id);
create index requests_recipient_idx on public.requests (recipient_user_id, status, updated_at desc, id);
create index requests_pair_idx on public.requests (brief_id, recipient_user_id, status);
create index messages_conversation_idx on public.messages (conversation_id, created_at, id);
create index notifications_user_idx on public.notifications (user_id, read_at, created_at desc, id);

alter table public.media_upload_grants
  add constraint media_grant_request_fk foreign key (request_id) references public.requests(id) on delete cascade;

-- All direct RPC validation happens before casts, locks that reserve business
-- state, or marketplace_idempotency_begin. Errors intentionally expose codes only.
create function public.marketplace_validate_collaboration_control(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_correlation_id text, p_expected_route text
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_actor is null or p_route is distinct from p_expected_route
    or p_key is null or char_length(p_key) not between 8 and 128
    or p_request_hash is null or p_request_hash !~ '^[0-9a-f]{64}$'
    or p_correlation_id is null
    or p_correlation_id !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Mutation control arguments are invalid';
  end if;
end;
$$;

create function public.marketplace_validate_request_create_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Request payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['briefId','recipientUserId']
    or jsonb_typeof(p_payload->'briefId') <> 'string'
    or jsonb_typeof(p_payload->'recipientUserId') <> 'string'
    or (p_payload->>'briefId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or (p_payload->>'recipientUserId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Request fields are invalid';
  end if;
end;
$$;

create function public.marketplace_validate_request_transition_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_keys text[];
  v_action text;
  v_version numeric;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object'
    or jsonb_typeof(p_payload->'requestId') <> 'string'
    or jsonb_typeof(p_payload->'action') <> 'string'
    or jsonb_typeof(p_payload->'expectedVersion') <> 'number' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Transition fields are invalid';
  end if;
  v_action := p_payload->>'action';
  if v_action not in ('accept','decline','withdraw','cancel','confirm_cancel','open_dispute','resolve_cancel','resume') then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Use the dedicated agreement, submission, or completion action';
  end if;
  v_version := case when jsonb_typeof(p_payload->'expectedVersion') = 'number' then (p_payload->'expectedVersion')::numeric end;
  if (p_payload->>'requestId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or v_version is null or v_version <> trunc(v_version) or v_version not between 1 and 2147483647 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Transition fields are invalid';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_action in ('resolve_cancel','resume') then
    if v_keys is distinct from array['action','expectedVersion','reason','requestId']
      or jsonb_typeof(p_payload->'reason') <> 'string'
      or char_length(public.marketplace_trim_text(p_payload->>'reason')) not between 3 and 1000 then
      raise exception using errcode = 'P0001', message = 'invalid_submission: A valid moderator reason is required';
    end if;
  elsif v_keys is distinct from array['action','expectedVersion','requestId'] then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Participant transitions do not accept a reason';
  end if;
end;
$$;

create function public.marketplace_validate_message_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[]; v_body text;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Message payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['body','clientMessageId','requestId']
    or jsonb_typeof(p_payload->'requestId') <> 'string'
    or jsonb_typeof(p_payload->'clientMessageId') <> 'string'
    or jsonb_typeof(p_payload->'body') <> 'string'
    or (p_payload->>'requestId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or (p_payload->>'clientMessageId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Message fields are invalid';
  end if;
  v_body := public.marketplace_trim_text(p_payload->>'body');
  -- PostgreSQL text/JSONB cannot represent NUL; the strict HTTP schema rejects it
  -- before serialization. SQL independently enforces trimmed code-point length.
  if char_length(v_body) not between 1 and 4000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Message body is invalid';
  end if;
end;
$$;

create function public.marketplace_collaboration_notify(
  p_user uuid, p_type text, p_title text, p_body text, p_request uuid, p_dedupe text
) returns void language plpgsql security definer set search_path = '' as $$
declare v_link text := '/talent/requests/' || p_request::text;
begin
  insert into public.notifications (user_id, type, title, body, link, dedupe_key)
    values (p_user, p_type, p_title, p_body, v_link, p_dedupe)
    on conflict (dedupe_key) do nothing;
  perform public.marketplace_enqueue_job('notification',
    jsonb_build_object('userId', p_user, 'type', p_type, 'title', p_title, 'body', p_body, 'link', v_link), p_dedupe);
end;
$$;

-- Returns only lifecycle facts. The caller holds the actor membership lock;
-- this fresh role read also invalidates cached moderator successes on revocation.
create function public.marketplace_request_transition_target(
  p_actor uuid, p_request public.requests, p_action text, p_expected integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_next public.request_status;
  v_other uuid;
  v_moderator boolean;
begin
  select role in ('moderator','admin') into v_moderator from public.marketplace_users where id = p_actor;
  if p_request.sender_id <> p_actor and p_request.recipient_user_id <> p_actor then
    if not coalesce(v_moderator, false) or p_action not in ('resolve_cancel','resume') then
      raise exception using errcode = 'P0001', message = 'forbidden: You are not a participant in this request';
    end if;
  end if;
  if p_request.version <> p_expected then
    raise exception using errcode = 'P0001', message = 'version_conflict: The request changed before this action was applied';
  end if;
  v_next := p_request.status;
  if p_action in ('resolve_cancel','resume') then
    if not coalesce(v_moderator, false) or p_request.status <> 'disputed' or p_request.disputed_from is null then
      raise exception using errcode = 'P0001', message = 'forbidden: Current moderator access and a disputed request are required';
    end if;
    v_next := case p_action when 'resolve_cancel' then 'cancelled'::public.request_status else p_request.disputed_from end;
  elsif p_action = 'accept' and p_request.status = 'sent' and p_actor = p_request.recipient_user_id then v_next := 'agreement_pending';
  elsif p_action = 'decline' and p_request.status = 'sent' and p_actor = p_request.recipient_user_id then v_next := 'declined';
  elsif p_action = 'withdraw' and p_request.status = 'sent' and p_actor = p_request.sender_id then v_next := 'withdrawn';
  elsif p_action = 'cancel' and p_request.status = 'agreement_pending' and p_actor in (p_request.sender_id, p_request.recipient_user_id) then v_next := 'cancelled';
  elsif p_action = 'cancel' and p_request.status = 'active'
    and p_actor in (p_request.sender_id, p_request.recipient_user_id) then
    if p_request.cancellation_requested_by is not null then
      raise exception using errcode = 'P0001', message = 'invalid_transition: Cancellation is already pending or unavailable';
    end if;
    return jsonb_build_object('cancellationPending', true, 'other',
      case when p_actor = p_request.sender_id then p_request.recipient_user_id else p_request.sender_id end);
  elsif p_action = 'confirm_cancel' and p_request.status = 'active' and p_request.cancellation_requested_by is not null
    and p_request.cancellation_requested_by <> p_actor and p_actor in (p_request.sender_id, p_request.recipient_user_id) then v_next := 'cancelled';
  elsif p_action = 'open_dispute' and p_request.status in ('active','submitted')
    and p_actor in (p_request.sender_id, p_request.recipient_user_id) then v_next := 'disputed';
  else
    raise exception using errcode = 'P0001', message = 'invalid_transition: This action is not allowed in the current state';
  end if;
  if v_next = p_request.status then
    raise exception using errcode = 'P0001', message = 'invalid_transition: No valid previous state exists';
  end if;
  v_other := case when p_actor = p_request.sender_id then p_request.recipient_user_id else p_request.sender_id end;
  return jsonb_build_object('next', v_next, 'other', v_other, 'disputedFrom', case when v_next = 'disputed' then p_request.status else null end,
    'cancellationPending', false);
end;
$$;

create function public.marketplace_request_create(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_recipient_member public.marketplace_users%rowtype;
  v_profile public.talent_profiles%rowtype;
  v_brief public.briefs%rowtype;
  v_request public.requests%rowtype;
  v_conversation public.conversations%rowtype;
  v_result jsonb;
  v_recipient uuid;
  v_lock_first uuid;
  v_lock_second uuid;
  v_brief_id uuid;
  v_ineligibility text;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_request_create');
  perform public.marketplace_validate_request_create_payload(p_payload);
  v_brief_id := (p_payload->>'briefId')::uuid;
  v_recipient := (p_payload->>'recipientUserId')::uuid;
  if v_recipient = p_actor then
    raise exception using errcode = 'P0001', message = 'invalid_submission: You cannot request your own profile';
  end if;
  -- Lowest id first: reciprocal creates that locked the actor membership before
  -- the recipient membership deadlocked each other on these two rows. The order
  -- comes from the two single-row statements, not from a shared scan; an IN-list
  -- statement would only order locks by whatever plan the planner picks.
  select least(p_actor, v_recipient), greatest(p_actor, v_recipient)
    into v_lock_first, v_lock_second;
  perform id from public.marketplace_users where id = v_lock_first for update;
  perform id from public.marketplace_users where id = v_lock_second for update;
  select * into v_member from public.marketplace_users where id = p_actor;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_brief from public.briefs where id = v_brief_id and owner_id = p_actor for update;
  if not found or v_brief.status <> 'published' then
    raise exception using errcode = 'P0001', message = 'brief_not_found: Your published brief was not found';
  end if;
  -- Hash conflicts are decided after current actor/brief authorization but
  -- before target lookup. A first invalid target rolls back this reservation.
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  select * into v_recipient_member from public.marketplace_users where id = v_recipient;
  if not found or not public.marketplace_is_verified(v_recipient) then
    raise exception using errcode = 'P0001', message = 'verification_required: The recipient must be a current verified adult';
  end if;
  select * into v_profile from public.talent_profiles where user_id = v_recipient for update;
  perform from public.profile_roles where profile_id = v_profile.id for update;
  perform from public.profile_skills where profile_id = v_profile.id for update;
  perform from public.brief_invites where brief_id = v_brief.id and user_id = v_recipient for update;
  perform from public.blocks where (blocker_id = p_actor and blocked_id = v_recipient) or (blocker_id = v_recipient and blocked_id = p_actor) for update;
  if v_brief.deadline < current_date then
    raise exception using errcode = 'P0001', message = 'profile_unavailable: The brief deadline has passed';
  end if;
  if exists (select 1 from public.blocks b where (b.blocker_id = p_actor and b.blocked_id = v_recipient) or (b.blocker_id = v_recipient and b.blocked_id = p_actor)) then
    raise exception using errcode = 'P0001', message = 'blocked: A request cannot be sent between blocked accounts';
  end if;
  if v_brief.visibility = 'invite_only' and not exists (select 1 from public.brief_invites i where i.brief_id = v_brief.id and i.user_id = v_recipient) then
    raise exception using errcode = 'P0001', message = 'invitation_required: Invite this verified adult before sending a request';
  end if;
  v_ineligibility := public.marketplace_provider_ineligibility(v_brief.id, v_recipient);
  if v_ineligibility is not null then
    raise exception using errcode = 'P0001', message = 'profile_unavailable: The provider does not satisfy every brief requirement';
  end if;
  -- Lock any existing pair request before reserving/checking idempotency.
  perform id from public.requests where brief_id = v_brief.id and recipient_user_id = v_recipient
    and status in ('sent','agreement_pending','active','submitted','disputed') for update;
  -- The idempotency reservation above is held through pair serialization.
  if v_result is not null then
    select * into v_request from public.requests where id = (v_result->'body'->'request'->>'id')::uuid for update;
    if not found or v_request.status <> 'sent' then
      raise exception using errcode = 'P0001', message = 'invalid_transition: The original request is no longer sent';
    end if;
    return v_result;
  end if;
  insert into public.requests (brief_id, sender_id, recipient_user_id) values (v_brief.id, p_actor, v_recipient) returning * into v_request;
  insert into public.conversations (request_id) values (v_request.id) returning * into v_conversation;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'request.create', 'request', v_request.id::text, p_correlation_id);
  perform public.marketplace_collaboration_notify(v_recipient, 'request_received', 'New collaboration request',
    'A brief owner sent you a request.', v_request.id, 'request_received:' || v_request.id::text);
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'request', to_jsonb(v_request)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when unique_violation or data_exception or check_violation or not_null_violation then
  if sqlerrm like '%one_open_request_per_pair%' then
    raise exception using errcode = 'P0001', message = 'request_exists: An open request already exists for this brief and profile';
  end if;
  if sqlstate = '23505' then raise; end if;
  raise exception using errcode = 'P0001', message = 'invalid_submission: Request fields are invalid';
end;
$$;

create function public.marketplace_request_transition(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_result jsonb;
  v_target jsonb;
  v_request_id uuid;
  v_action text;
  v_expected integer;
  v_reason text;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_request_transition');
  perform public.marketplace_validate_request_transition_payload(p_payload);
  v_request_id := (p_payload->>'requestId')::uuid;
  v_action := p_payload->>'action';
  v_expected := (p_payload->'expectedVersion')::integer;
  v_reason := case when jsonb_typeof(p_payload->'reason') = 'string' then public.marketplace_trim_text(p_payload->>'reason') end;
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is null then
    select * into v_request from public.requests where id = v_request_id for update;
    if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
  else
    -- The recorded action is what advanced the version, so a replay must not
    -- re-run the state machine; it re-checks that the row still shows the
    -- cached outcome and that the actor has not lost authority.
    select * into v_request from public.requests where id = (v_result->'body'->'request'->>'id')::uuid for update;
    if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
    if v_request.version <> (v_result->'body'->'request'->>'version')::integer
      or v_request.status::text <> (v_result->'body'->'request'->>'status') then
      raise exception using errcode = 'P0001', message = 'version_conflict: The request changed after this action was applied';
    end if;
    if v_request.sender_id <> p_actor and v_request.recipient_user_id <> p_actor then
      perform 1 from public.marketplace_users
        where id = p_actor and role in ('moderator','admin') and v_action in ('resolve_cancel','resume');
      if not found then
        raise exception using errcode = 'P0001', message = 'forbidden: You are not a participant in this request';
      end if;
    end if;
    return v_result;
  end if;
  v_target := public.marketplace_request_transition_target(p_actor, v_request, v_action, v_expected);
  if (v_target->>'cancellationPending')::boolean then
    update public.requests set cancellation_requested_by = p_actor, completion_confirmed_by = null,
      version = version + 1, updated_at = now() where id = v_request.id returning * into v_request;
    insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
      values (p_actor, 'request.cancel_requested', 'request', v_request.id::text,
        jsonb_build_object('status', v_request.status), p_correlation_id);
    perform public.marketplace_collaboration_notify((v_target->>'other')::uuid, 'cancellation_requested', 'Cancellation requested',
      'Your collaborator requested cancellation. Confirm it to close the collaboration.', v_request.id,
      'cancellation_requested:' || v_request.id::text || ':' || v_request.version::text);
    v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'request', to_jsonb(v_request), 'cancellationPending', true));
  else
    update public.requests set status = (v_target->>'next')::public.request_status, disputed_from = (v_target->>'disputedFrom')::public.request_status,
      cancellation_requested_by = null, completion_confirmed_by = null, version = version + 1, updated_at = now()
      where id = v_request.id returning * into v_request;
    insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
      values (p_actor, 'request.' || v_action, 'request', v_request.id::text,
        jsonb_build_object('status', v_request.status) || case when v_action in ('resolve_cancel','resume') then jsonb_build_object('reason', v_reason) else '{}'::jsonb end,
        p_correlation_id);
    if v_action in ('resolve_cancel','resume') then
      perform public.marketplace_collaboration_notify(v_request.sender_id, 'request_updated', 'Collaboration updated',
        'A moderator updated your collaboration request.', v_request.id, 'request_updated:' || v_request.id::text || ':' || v_request.version::text || ':' || v_request.sender_id::text);
      perform public.marketplace_collaboration_notify(v_request.recipient_user_id, 'request_updated', 'Collaboration updated',
        'A moderator updated your collaboration request.', v_request.id, 'request_updated:' || v_request.id::text || ':' || v_request.version::text || ':' || v_request.recipient_user_id::text);
    else
      perform public.marketplace_collaboration_notify((v_target->>'other')::uuid, 'request_updated', 'Collaboration updated',
        'Your collaboration request was updated.', v_request.id, 'request_updated:' || v_request.id::text || ':' || v_request.version::text);
    end if;
    v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'request', to_jsonb(v_request)));
  end if;
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Transition fields are invalid';
end;
$$;

create function public.marketplace_message_send(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_conversation public.conversations%rowtype;
  v_message public.messages%rowtype;
  v_result jsonb;
  v_request_id uuid;
  v_client_id uuid;
  v_body text;
  v_other uuid;
  v_is_new boolean := false;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_message_send');
  perform public.marketplace_validate_message_payload(p_payload);
  v_request_id := (p_payload->>'requestId')::uuid;
  v_client_id := (p_payload->>'clientMessageId')::uuid;
  v_body := public.marketplace_trim_text(p_payload->>'body');
  -- This membership lock is what makes the (conversation_id, sender_id,
  -- client_message_id) unique index unbreachable: only this function inserts
  -- messages, the key includes sender_id, so concurrent sends collide here and the
  -- loser replays the committed row below. A second messages writer would break it.
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  select * into v_request from public.requests
    where id = case when v_result is null then v_request_id else (
      select r.id from public.requests r join public.conversations c on c.request_id = r.id
      join public.messages m on m.conversation_id = c.id
      where m.id = (v_result->'body'->'message'->>'id')::uuid and m.sender_id = p_actor
        and m.client_message_id = v_client_id and m.body = v_body
    ) end for update;
  if not found then
    if v_result is not null then
      raise exception using errcode = 'P0001', message = 'request_not_found: The original message is no longer available';
    end if;
    raise exception using errcode = 'P0001', message = 'forbidden: You are not a participant in this conversation';
  end if;
  if v_request.sender_id <> p_actor and v_request.recipient_user_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: You are not a participant in this conversation';
  end if;
  if v_request.status not in ('sent','agreement_pending','active','submitted','disputed') then
    raise exception using errcode = 'P0001', message = 'invalid_transition: This conversation is closed';
  end if;
  if exists (select 1 from public.blocks b where (b.blocker_id = v_request.sender_id and b.blocked_id = v_request.recipient_user_id)
    or (b.blocker_id = v_request.recipient_user_id and b.blocked_id = v_request.sender_id)) then
    raise exception using errcode = 'P0001', message = 'blocked: Messaging is unavailable between blocked accounts';
  end if;
  select * into v_conversation from public.conversations where request_id = v_request.id for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Conversation not found'; end if;
  select * into v_message from public.messages where conversation_id = v_conversation.id and sender_id = p_actor and client_message_id = v_client_id for update;
  if found and v_message.body <> v_body then
    raise exception using errcode = 'P0001', message = 'idempotency_conflict: This client message ID already has different content';
  end if;
  if v_result is not null then
    select * into v_message from public.messages where id = (v_result->'body'->'message'->>'id')::uuid
      and conversation_id = v_conversation.id and sender_id = p_actor and client_message_id = v_client_id and body = v_body for update;
    if not found then raise exception using errcode = 'P0001', message = 'request_not_found: The original message is no longer available'; end if;
  elsif v_message.id is null then
    insert into public.messages (conversation_id, sender_id, client_message_id, body)
      values (v_conversation.id, p_actor, v_client_id, v_body) returning * into v_message;
    v_is_new := true;
  end if;
  v_other := case when p_actor = v_request.sender_id then v_request.recipient_user_id else v_request.sender_id end;
  if v_is_new then
    perform public.marketplace_collaboration_notify(v_other, 'message_received', 'New message',
      'You have a new collaboration message.', v_request.id,
      'message:' || v_conversation.id::text || ':' || p_actor::text || ':' || v_client_id::text);
  end if;
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'message', to_jsonb(v_message)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Message fields are invalid';
end;
$$;

revoke all on function public.marketplace_validate_collaboration_control(uuid,text,text,text,text,text),
  public.marketplace_validate_request_create_payload(jsonb),
  public.marketplace_validate_request_transition_payload(jsonb),
  public.marketplace_validate_message_payload(jsonb),
  public.marketplace_collaboration_notify(uuid,text,text,text,uuid,text),
  public.marketplace_request_transition_target(uuid,public.requests,text,integer),
  public.marketplace_request_create(uuid,text,text,text,jsonb,text),
  public.marketplace_request_transition(uuid,text,text,text,jsonb,text),
  public.marketplace_message_send(uuid,text,text,text,jsonb,text)
  from public, anon, authenticated;
grant execute on function public.marketplace_validate_collaboration_control(uuid,text,text,text,text,text),
  public.marketplace_validate_request_create_payload(jsonb),
  public.marketplace_validate_request_transition_payload(jsonb),
  public.marketplace_validate_message_payload(jsonb),
  public.marketplace_collaboration_notify(uuid,text,text,text,uuid,text),
  public.marketplace_request_transition_target(uuid,public.requests,text,integer),
  public.marketplace_request_create(uuid,text,text,text,jsonb,text),
  public.marketplace_request_transition(uuid,text,text,text,jsonb,text),
  public.marketplace_message_send(uuid,text,text,text,jsonb,text)
  to service_role;
