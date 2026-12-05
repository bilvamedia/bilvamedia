insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('portfolio-private', 'portfolio-private', false, 104857600, array['image/jpeg','image/png','image/webp','video/mp4','video/webm']),
  ('deliverables-private', 'deliverables-private', false, 104857600, array['image/jpeg','image/png','image/webp','video/mp4','video/webm','application/pdf']),
  ('verification-private', 'verification-private', false, 10485760, array['image/jpeg','image/png','image/webp','application/pdf'])
on conflict (id) do nothing;

alter table public.portfolio_items
  add column moderation_reason text,
  add constraint portfolio_moderation_reason_check check (
    moderation_reason is null
    or (moderation_status = 'rejected' and char_length(moderation_reason) between 3 and 1000 and moderation_reason = btrim(moderation_reason))
  ),
  add constraint portfolio_external_url_http_check check (
    external_url is null
    or (external_url = btrim(external_url) and external_url ~* '^https?://[^/?#[:space:]]+(?:[/?#][^[:space:]]*)?$')
  );

create table public.media_upload_grants (
  bucket text not null check (bucket in ('portfolio-private','deliverables-private','verification-private')),
  path text not null check (char_length(path) between 1 and 300),
  user_id uuid not null references public.marketplace_users(id) on delete cascade,
  purpose text not null check (purpose in ('portfolio','verification','deliverable')),
  request_id uuid,
  mime_type text not null check (mime_type in ('image/jpeg','image/png','image/webp','video/mp4','video/webm','application/pdf')),
  size_bytes bigint not null check (size_bytes > 0),
  attached_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (bucket, path),
  check (
    (bucket = 'portfolio-private' and purpose = 'portfolio')
    or (bucket = 'verification-private' and purpose = 'verification')
    or (bucket = 'deliverables-private' and purpose = 'deliverable')
  )
);

alter table public.media_upload_grants enable row level security;

create or replace function public.marketplace_enqueue_job(
  p_type text, p_payload jsonb, p_dedupe_key text, p_available_at timestamptz default now()
) returns bigint
language plpgsql security definer set search_path = public
as $$
declare v_id bigint;
begin
  insert into public.jobs (type, payload, dedupe_key, available_at)
  values (p_type, p_payload, p_dedupe_key, p_available_at)
  on conflict (dedupe_key) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.jobs where dedupe_key = p_dedupe_key;
  end if;
  return v_id;
end;
$$;

revoke all on function public.marketplace_enqueue_job(text,jsonb,text,timestamptz) from public, anon, authenticated;
grant execute on function public.marketplace_enqueue_job(text,jsonb,text,timestamptz) to service_role;

revoke all on public.media_upload_grants from public, anon, authenticated;
grant all on public.media_upload_grants to service_role;

create index media_grant_request_idx on public.media_upload_grants (request_id, purpose);

create or replace function public.marketplace_reject_attached_media_update()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (
    select 1 from public.media_upload_grants g
    where g.bucket = old.bucket_id and g.path = old.name and g.attached_at is not null
  ) then
    raise exception using errcode = 'P0001', message = 'media_immutable: Attached media cannot be overwritten';
  end if;
  return new;
end;
$$;

create trigger marketplace_attached_media_immutable
before update of bucket_id, name, metadata on storage.objects
for each row execute function public.marketplace_reject_attached_media_update();

revoke all on function public.marketplace_reject_attached_media_update() from public, anon, authenticated;

create or replace function public.marketplace_storage_object_metadata(p_bucket text, p_path text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('mimeType', lower(metadata->>'mimetype'), 'size', metadata->>'size')
  from storage.objects where bucket_id = p_bucket and name = p_path;
$$;

create or replace function public.marketplace_validate_portfolio_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Portfolio payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) as payload_keys(object_key);
  if v_keys is distinct from array['description','externalUrl','kind','profileId','rightsDeclared','storagePath','title'] then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Portfolio fields are invalid';
  end if;
  if jsonb_typeof(p_payload->'profileId') <> 'string'
    or (p_payload->>'profileId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or jsonb_typeof(p_payload->'kind') <> 'string'
    or (p_payload->>'kind') not in ('image','video','link')
    or jsonb_typeof(p_payload->'title') <> 'string'
    or char_length(btrim(p_payload->>'title')) not between 1 and 140
    or jsonb_typeof(p_payload->'description') <> 'string'
    or char_length(p_payload->>'description') > 2000
    or jsonb_typeof(p_payload->'rightsDeclared') <> 'boolean'
    or (p_payload->>'rightsDeclared') <> 'true' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Portfolio fields are invalid';
  end if;
  if jsonb_typeof(p_payload->'storagePath') not in ('null','string')
    or jsonb_typeof(p_payload->'externalUrl') not in ('null','string') then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Portfolio media fields are invalid';
  end if;
  if p_payload->>'kind' = 'link' then
    if jsonb_typeof(p_payload->'externalUrl') <> 'string'
      or p_payload->>'externalUrl' is null
      or char_length(p_payload->>'externalUrl') not between 1 and 2048
      or p_payload->>'externalUrl' <> btrim(p_payload->>'externalUrl')
      or p_payload->>'externalUrl' !~* '^https?://[^/?#[:space:]]+(?:[/?#][^[:space:]]*)?$'
      or jsonb_typeof(p_payload->'storagePath') <> 'null' then
      raise exception using errcode = 'P0001', message = 'invalid_submission: Link work requires only an absolute HTTP(S) URL';
    end if;
  elsif jsonb_typeof(p_payload->'storagePath') <> 'string'
    or char_length(p_payload->>'storagePath') not between 1 and 300
    or p_payload->>'storagePath' <> btrim(p_payload->>'storagePath')
    or p_payload->>'storagePath' like '%\%'
    or exists (
      select 1 from regexp_split_to_table(p_payload->>'storagePath', '/') part
      where part in ('', '.', '..')
    )
    or jsonb_typeof(p_payload->'externalUrl') <> 'null' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Uploaded work requires only a Storage path';
  end if;
end;
$$;

create or replace function public.marketplace_portfolio_add(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_result jsonb;
  v_item public.portfolio_items%rowtype;
  v_profile public.talent_profiles%rowtype;
  v_grant public.media_upload_grants%rowtype;
  v_mime text;
  v_size text;
begin
  perform public.marketplace_validate_portfolio_payload(p_payload);
  if not public.marketplace_can_enter(p_actor) then
    raise exception using errcode = 'P0001', message = 'invitation_required: An invited adult with an active account is required';
  end if;
  perform public.marketplace_require_verified(p_actor);
  select * into v_profile from public.talent_profiles
    where id = (p_payload->>'profileId')::uuid and user_id = p_actor for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'forbidden: This profile cannot be edited';
  end if;
  if v_profile.visibility = 'suspended' then
    raise exception using errcode = 'P0001', message = 'forbidden: This profile cannot be edited';
  end if;

  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;

  if p_payload->>'kind' <> 'link' then
    select * into v_grant from public.media_upload_grants g
      where g.bucket = 'portfolio-private' and g.path = p_payload->>'storagePath'
        and g.user_id = p_actor and g.purpose = 'portfolio' and g.attached_at is null for update;
    if not found then
      raise exception using errcode = 'P0001', message = 'media_not_authorized: Upload portfolio media through this account first';
    end if;
    select lower(metadata->>'mimetype'), metadata->>'size' into v_mime, v_size from storage.objects
      where bucket_id = 'portfolio-private' and name = p_payload->>'storagePath'
      for update;
    if not found then
      raise exception using errcode = 'P0001', message = 'media_missing: Complete the upload before attaching it';
    end if;
    if v_mime <> v_grant.mime_type or v_size is distinct from v_grant.size_bytes::text
      or v_mime not in ('image/jpeg','image/png','image/webp','video/mp4','video/webm') then
      raise exception using errcode = 'P0001', message = 'media_missing: Uploaded file metadata does not match the grant';
    end if;
    if (p_payload->>'kind' = 'image' and v_mime not like 'image/%')
      or (p_payload->>'kind' = 'video' and v_mime not like 'video/%') then
      raise exception using errcode = 'P0001', message = 'invalid_submission: Portfolio kind must match the uploaded media type';
    end if;
  end if;

  insert into public.portfolio_items (profile_id, kind, storage_path, external_url, title, description, rights_declared_at, moderation_status)
  values (v_profile.id, (p_payload->>'kind')::public.portfolio_kind, p_payload->>'storagePath', btrim(p_payload->>'externalUrl'),
    btrim(p_payload->>'title'), p_payload->>'description', now(), 'pending') returning * into v_item;
  if p_payload->>'kind' <> 'link' then
    update public.media_upload_grants set attached_at = now()
      where bucket = 'portfolio-private' and path = p_payload->>'storagePath';
  end if;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'portfolio.add', 'portfolio_item', v_item.id::text, p_correlation_id);
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'item', to_jsonb(v_item)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Portfolio fields are invalid';
end;
$$;

create or replace function public.marketplace_verification_attach(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_result jsonb;
  v_case public.verification_cases%rowtype;
  v_grant public.media_upload_grants%rowtype;
  v_mime text;
  v_size text;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object'
    or p_payload <> jsonb_build_object('path', p_payload->'path')
    or jsonb_typeof(p_payload->'path') <> 'string'
    or char_length(p_payload->>'path') not between 1 and 300
    or p_payload->>'path' <> btrim(p_payload->>'path')
    or p_payload->>'path' like '%\%'
    or exists (select 1 from regexp_split_to_table(p_payload->>'path', '/') part where part in ('', '.', '..')) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: path must be a safe Storage path';
  end if;
  if not public.marketplace_can_enter(p_actor) then
    raise exception using errcode = 'P0001', message = 'invitation_required: An invited adult with an active account is required';
  end if;
  select * into v_case from public.verification_cases where user_id = p_actor for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'profile_required: Start verification first';
  end if;
  if v_case.status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'verification_locked: This verification case is locked';
  end if;

  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;

  select * into v_grant from public.media_upload_grants g
    where g.bucket = 'verification-private' and g.path = p_payload->>'path'
      and g.user_id = p_actor and g.purpose = 'verification' and g.attached_at is null for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'media_not_authorized: Upload verification evidence through this account first';
  end if;
  select lower(metadata->>'mimetype'), metadata->>'size' into v_mime, v_size from storage.objects
    where bucket_id = 'verification-private' and name = p_payload->>'path'
    for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'media_missing: Complete the upload before attaching it';
  end if;
  if v_mime <> v_grant.mime_type or v_size is distinct from v_grant.size_bytes::text
    or v_mime not in ('image/jpeg','image/png','image/webp','application/pdf') then
    raise exception using errcode = 'P0001', message = 'media_missing: Uploaded file metadata does not match the grant';
  end if;
  update public.verification_cases set storage_path = p_payload->>'path', updated_at = now() where id = v_case.id returning * into v_case;
  update public.media_upload_grants set attached_at = now() where bucket = 'verification-private' and path = p_payload->>'path';
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'verification.attach', 'verification_case', v_case.id::text, p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'verification', to_jsonb(v_case)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception then
  raise exception using errcode = 'P0001', message = 'invalid_submission: path must be a safe Storage path';
end;
$$;

create or replace function public.marketplace_portfolio_moderate(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_result jsonb;
  v_item public.portfolio_items%rowtype;
  v_profile public.talent_profiles%rowtype;
  v_member public.marketplace_users%rowtype;
  v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Moderation payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) as payload_keys(object_key);
  if v_keys is distinct from array['decision','itemId','reason']
    or jsonb_typeof(p_payload->'itemId') <> 'string'
    or (p_payload->>'itemId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or jsonb_typeof(p_payload->'decision') <> 'string'
    or (p_payload->>'decision') not in ('approved','rejected')
    or jsonb_typeof(p_payload->'reason') <> 'string'
    or char_length(btrim(p_payload->>'reason')) > 1000
    or (p_payload->>'decision' = 'rejected' and char_length(btrim(p_payload->>'reason')) not between 3 and 1000) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Moderation fields are invalid';
  end if;
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or v_member.role not in ('moderator','admin')
    or v_member.verification_status <> 'approved' or v_member.adult_attested_at is null or v_member.invited_at is null
    or v_member.suspended_at is not null or v_member.deletion_requested_at is not null or v_member.deletion_completed_at is not null then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;
  select * into v_item from public.portfolio_items where id = (p_payload->>'itemId')::uuid for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'portfolio_not_found: Portfolio item not found';
  end if;
  if v_item.moderation_status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Only pending items can be moderated here; use takedown for published work';
  end if;

  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;

  select * into v_profile from public.talent_profiles where id = v_item.profile_id;
  update public.portfolio_items set
    moderation_status = (p_payload->>'decision')::public.moderation_status,
    moderation_reason = case when p_payload->>'decision' = 'rejected' then btrim(p_payload->>'reason') else null end,
    updated_at = now()
    where id = v_item.id returning * into v_item;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'portfolio.' || (p_payload->>'decision'), 'portfolio_item', v_item.id::text,
      jsonb_build_object('decision', p_payload->>'decision'), p_correlation_id);
  perform public.marketplace_enqueue_job('notification',
    jsonb_build_object('userId', v_profile.user_id, 'type', 'portfolio_moderated',
      'title', 'Work sample reviewed', 'body', 'Your work sample was ' || (p_payload->>'decision') || '.',
      'link', '/talent/profile/edit'),
    'portfolio_moderated:' || v_item.id::text || ':' || (p_payload->>'decision'));
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'item', to_jsonb(v_item)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Moderation fields are invalid';
end;
$$;

revoke all on function public.marketplace_validate_portfolio_payload(jsonb),
  public.marketplace_storage_object_metadata(text,text),
  public.marketplace_portfolio_add(uuid,text,text,text,jsonb,text),
  public.marketplace_verification_attach(uuid,text,text,text,jsonb,text),
  public.marketplace_portfolio_moderate(uuid,text,text,text,jsonb,text)
from public, anon, authenticated;
grant execute on function public.marketplace_storage_object_metadata(text,text),
  public.marketplace_portfolio_add(uuid,text,text,text,jsonb,text),
  public.marketplace_verification_attach(uuid,text,text,text,jsonb,text),
  public.marketplace_portfolio_moderate(uuid,text,text,text,jsonb,text)
to service_role;
