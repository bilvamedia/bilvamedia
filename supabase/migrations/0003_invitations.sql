create type public.access_request_status as enum ('pending', 'approved', 'rejected');
create type public.invitation_status as enum ('issued', 'accepted', 'revoked', 'expired');

create table public.access_requests (
  id uuid primary key default gen_random_uuid(),
  email text not null check (char_length(email) between 1 and 254 and email = lower(btrim(email))),
  role text not null check (char_length(btrim(role)) between 1 and 80),
  city text not null check (char_length(btrim(city)) between 1 and 100),
  request_key uuid not null unique,
  status public.access_request_status not null default 'pending',
  reviewed_by uuid references public.marketplace_users(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  check (
    (status = 'pending' and reviewed_by is null and reviewed_at is null)
    or (status in ('approved', 'rejected') and reviewed_at is not null)
  )
);

create table public.invitations (
  id uuid primary key default gen_random_uuid(),
  email text not null check (char_length(email) between 1 and 254 and email = lower(btrim(email))),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  status public.invitation_status not null default 'issued',
  issued_by uuid references public.marketplace_users(id) on delete set null,
  accepted_by uuid references public.marketplace_users(id) on delete set null,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check (
    (status = 'accepted' and accepted_at is not null and accepted_at <= expires_at and revoked_at is null)
    or (status <> 'accepted' and accepted_by is null and accepted_at is null)
  ),
  check ((status = 'revoked') = (revoked_at is not null))
);

alter table public.access_requests enable row level security;
alter table public.invitations enable row level security;

revoke all on public.access_requests, public.invitations from public, anon, authenticated;
revoke all on type public.access_request_status, public.invitation_status from public, anon, authenticated;
grant all on public.access_requests, public.invitations to service_role;
grant usage on type public.access_request_status, public.invitation_status to service_role;

create index access_requests_queue_idx on public.access_requests (status, created_at desc, id desc);
create index access_requests_created_at_id_idx on public.access_requests (created_at desc, id desc);
create index invitations_email_idx on public.invitations (email, status, created_at desc);
create index invitations_accepted_by_idx on public.invitations (accepted_by, created_at desc);

-- Public requests use their unique request_key because idempotency_keys.actor_id
-- is intentionally non-null. A replay returns the current safe representation;
-- reusing a key with different normalized input is a conflict.
create or replace function public.marketplace_access_request(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_row public.access_requests%rowtype;
  v_result jsonb;
  v_inserted boolean;
  v_request_key uuid;
  v_email text;
  v_role text;
  v_city text;
begin
  if p_actor is not null then
    raise exception using errcode = 'P0001', message = 'forbidden: Public access requests have no actor';
  end if;
  if p_payload is null or p_key is null or p_key <> p_payload->>'requestKey' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Access request key does not match its payload';
  end if;
  v_request_key := (p_payload->>'requestKey')::uuid;
  v_email := lower(btrim(p_payload->>'email'));
  v_role := btrim(p_payload->>'role');
  v_city := btrim(p_payload->>'city');
  if v_email is null or v_role is null or v_city is null
    or char_length(v_email) not between 1 and 254
    or char_length(v_role) not between 1 and 80
    or char_length(v_city) not between 1 and 100 then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Access request fields are invalid';
  end if;

  insert into public.access_requests (request_key, email, role, city)
    values (v_request_key, v_email, v_role, v_city)
    on conflict (request_key) do nothing
    returning * into v_row;
  v_inserted := found;
  if not v_inserted then
    select * into v_row from public.access_requests where request_key = v_request_key;
    if not found or v_row.email <> v_email or v_row.role <> v_role or v_row.city <> v_city then
      raise exception using errcode = 'P0001', message = 'idempotency_conflict: This request key was already used for a different request';
    end if;
  else
    insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
      values (null, 'access.request', 'access_request', v_row.id, '{"status":"pending"}'::jsonb, p_correlation_id);
  end if;

  v_result := jsonb_build_object(
    'status', case when v_inserted then 201 else 200 end,
    'body', jsonb_build_object('ok', true, 'accessRequest', jsonb_build_object(
      'id', v_row.id, 'email', v_row.email, 'role', v_row.role, 'city', v_row.city,
      'status', v_row.status, 'createdAt', v_row.created_at
    ))
  );
  return v_result;
end;
$$;

create or replace function public.marketplace_access_decide(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_row public.access_requests%rowtype;
  v_result jsonb;
  v_decision text;
begin
  perform public.marketplace_require_verified(p_actor);
  if not exists (
    select 1 from public.marketplace_users where id = p_actor and role in ('moderator', 'admin')
  ) then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;

  select * into v_row from public.access_requests where id = (p_payload->>'accessRequestId')::uuid for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'not_found: Access request was not found';
  end if;
  if v_row.status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'version_conflict: Access request was already reviewed';
  end if;
  v_decision := p_payload->>'decision';
  if v_decision not in ('approved', 'rejected') then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Decision must be approved or rejected';
  end if;
  update public.access_requests
    set status = v_decision::public.access_request_status, reviewed_by = p_actor, reviewed_at = now()
    where id = v_row.id;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'access.decide', 'access_request', v_row.id::text,
      jsonb_build_object('decision', v_decision), p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'status', v_decision));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.marketplace_invitation_write(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_member public.marketplace_users%rowtype;
  v_row public.invitations%rowtype;
  v_result jsonb;
  v_action text;
  v_now timestamptz;
  v_expires_at timestamptz;
  v_expires_in_days integer;
  v_email text;
  v_invite_id uuid;
  v_invited_at timestamptz;
begin
  if p_actor is null or p_payload is null then
    raise exception using errcode = 'P0001', message = 'verification_required: An active account is required';
  end if;
  v_action := p_payload->>'action';
  if v_action is null or v_action not in ('create', 'accept', 'revoke') then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Unknown invitation action';
  end if;

  select * into v_member from public.marketplace_users
    where id = p_actor and suspended_at is null and deletion_requested_at is null and deletion_completed_at is null
    for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'verification_required: An active account is required';
  end if;
  if v_action in ('create', 'revoke') then
    perform public.marketplace_require_verified(p_actor);
    if v_member.role not in ('moderator', 'admin') then
      raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
    end if;
  elsif v_member.adult_attested_at is null then
    raise exception using errcode = 'P0001', message = 'verification_required: Adult attestation is required before accepting an invitation';
  end if;

  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;

  if v_action = 'create' then
    v_email := lower(btrim(p_payload->>'email'));
    if v_email is null or char_length(v_email) not between 1 and 254
      or coalesce(p_payload->>'tokenHash', '') !~ '^[0-9a-f]{64}$' then
      raise exception using errcode = 'P0001', message = 'invalid_transition: Invitation fields are invalid';
    end if;
    v_expires_in_days := least(30, greatest(1, coalesce((p_payload->>'expiresInDays')::integer, 7)));
    v_now := clock_timestamp();
    v_expires_at := v_now + make_interval(days => v_expires_in_days);
    insert into public.invitations (email, token_hash, issued_by, expires_at)
      values (v_email, p_payload->>'tokenHash', p_actor, v_expires_at)
      returning id into v_invite_id;
    insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
      values (p_actor, 'invitation.create', 'invitation', v_invite_id::text,
        jsonb_build_object('expiresInDays', v_expires_in_days), p_correlation_id);
    v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'created', true,
      'tokenHash', p_payload->>'tokenHash',
      'invitation', jsonb_build_object('id', v_invite_id, 'status', 'issued', 'expiresAt', v_expires_at)));
  elsif v_action = 'accept' then
    if coalesce(p_payload->>'tokenHash', '') !~ '^[0-9a-f]{64}$' then
      raise exception using errcode = 'P0001', message = 'not_found: Invitation was not found';
    end if;
    select * into v_row from public.invitations where token_hash = p_payload->>'tokenHash' for update;
    if not found then
      raise exception using errcode = 'P0001', message = 'not_found: Invitation was not found';
    end if;
    v_now := clock_timestamp();
    if v_row.email <> lower(btrim(v_member.email)) then
      raise exception using errcode = 'P0001', message = 'forbidden: Invitation belongs to another email';
    end if;
    if v_row.status <> 'issued' or v_row.expires_at <= v_now then
      raise exception using errcode = 'P0001', message = 'invalid_transition: Invitation is expired, revoked, or already used';
    end if;
    update public.invitations
      set status = 'accepted', accepted_by = p_actor, accepted_at = v_now
      where id = v_row.id;
    v_invited_at := coalesce(v_member.invited_at, v_now);
    update public.marketplace_users
      set invited_at = v_invited_at, updated_at = v_now
      where id = p_actor;
    insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
      values (p_actor, 'invitation.accept', 'invitation', v_row.id::text, '{}'::jsonb, p_correlation_id);
    v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'invitedAt', v_invited_at));
  elsif v_action = 'revoke' then
    select * into v_row from public.invitations where id = (p_payload->>'invitationId')::uuid for update;
    if not found then
      raise exception using errcode = 'P0001', message = 'not_found: Invitation was not found';
    end if;
    v_now := clock_timestamp();
    if v_row.status <> 'issued' then
      raise exception using errcode = 'P0001', message = 'invalid_transition: Only an issued invitation can be revoked';
    end if;
    update public.invitations set status = 'revoked', revoked_at = v_now where id = v_row.id;
    insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
      values (p_actor, 'invitation.revoke', 'invitation', v_row.id::text, '{}'::jsonb, p_correlation_id);
    v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'status', 'revoked'));
  end if;
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

revoke all on function public.marketplace_access_request(uuid,text,text,text,jsonb,text),
  public.marketplace_access_decide(uuid,text,text,text,jsonb,text),
  public.marketplace_invitation_write(uuid,text,text,text,jsonb,text)
  from public, anon, authenticated;
grant execute on function public.marketplace_access_request(uuid,text,text,text,jsonb,text),
  public.marketplace_access_decide(uuid,text,text,text,jsonb,text),
  public.marketplace_invitation_write(uuid,text,text,text,jsonb,text)
  to service_role;
