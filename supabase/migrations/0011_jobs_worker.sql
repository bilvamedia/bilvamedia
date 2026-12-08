-- Task 12: the durable worker and the moderator queues.
--
-- This migration adds the job-locking primitives the worker calls (claim with a
-- per-claim lock token, complete, defer, fail), the notification/export helpers it
-- drives, the atomic moderator RPCs behind the admin queue actions, and the opt-in
-- pg_cron scheduler.
--
-- Every function here follows the shipped Task 11A convention: `security definer`
-- with `set search_path = ''` and fully schema-qualified bodies; direct validation
-- of the payload and of the mutation control arguments before any cast, before any
-- lock that mutates state, and before marketplace_idempotency_begin, so a hostile
-- body raises invalid_submission instead of raw SQL and failures expose codes only.
-- Nothing is callable from public, anon or authenticated: one revoke block and one
-- service_role grant block at the bottom of the file cover every function.

-- The notification links queued by these RPCs are not limited to a single request
-- conversation any more (/talent/profile, /talent/privacy, /talent/admin?queue=...).
-- notifications_link_check as shipped by 0007 rejects all of them, so widen it to
-- the same in-app /talent namespace. The replacement is a strict superset of the old
-- pattern (still anchored to /talent, no scheme, no host, no dot-segments), so no
-- existing row can violate it. The constraint is discovered by definition rather than
-- by name so the widening is idempotent whatever the local naming happens to be.
do $$
declare v_conname text;
begin
  for v_conname in
    select con.conname
    from pg_catalog.pg_constraint con
    where con.conrelid = 'public.notifications'::regclass
      and con.contype = 'c'
      and pg_catalog.pg_get_constraintdef(con.oid) like '%/talent/requests%'
  loop
    execute format('alter table public.notifications drop constraint %I', v_conname);
  end loop;
end;
$$;

alter table public.notifications drop constraint if exists notifications_link_check;
alter table public.notifications add constraint notifications_link_check
  check (link ~ '^/talent(/[a-zA-Z0-9_-]+)*([?][a-zA-Z0-9_=&.-]+)?$' and char_length(link) <= 500);

create index if not exists jobs_recovery_idx on public.jobs (status, locked_at, id);

-- ---------------------------------------------------------------------------
-- Worker job lifecycle
--
-- claim_marketplace_job takes the next due job (or one whose lock is older than
-- ten minutes) with FOR UPDATE SKIP LOCKED, so two workers never obtain the same
-- row, and stamps a caller-generated lock token. Every later transition is bound
-- to that token: a worker that lost its lock can neither complete nor fail a job
-- another worker now owns.
-- ---------------------------------------------------------------------------

create or replace function public.claim_marketplace_job(p_token uuid)
returns public.jobs language plpgsql security definer set search_path = '' as $$
declare v_job public.jobs%rowtype;
begin
  if p_token is null then
    raise exception using errcode = 'P0001', message = 'invalid_submission: A lock token is required';
  end if;
  with candidate as (
    select id from public.jobs
    where (status = 'pending' and available_at <= now())
      or (status = 'running' and locked_at < now() - interval '10 minutes')
    order by available_at nulls first, id
    for update skip locked limit 1
  )
  update public.jobs j set status = 'running', locked_at = now(), lock_token = p_token,
    attempts = j.attempts + 1,
    available_at = now()
  from candidate c where j.id = c.id returning * into v_job;
  return v_job;
end;
$$;

create or replace function public.complete_marketplace_job(p_id bigint, p_token uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  update public.jobs set status = 'done', completed_at = now(), locked_at = null, lock_token = null, last_error = null
  where id = p_id and status = 'running' and lock_token = p_token;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

-- defer reverses the attempt charged by the claim: a job that is merely not due
-- yet (a retention window that has not elapsed) must not burn through its retries.
create or replace function public.defer_marketplace_job(p_id bigint, p_token uuid, p_available_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if p_available_at is null or p_available_at <= now() then
    raise exception using errcode = 'P0001', message = 'invalid_submission: A future availability time is required';
  end if;
  update public.jobs set status = 'pending', available_at = p_available_at,
    attempts = greatest(attempts - 1, 0), locked_at = null, lock_token = null, last_error = null, completed_at = null
  where id = p_id and status = 'running' and lock_token = p_token;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

-- last_error only ever stores a sanitised error code. Anything that does not look
-- like one (a driver message, a URL with credentials, a stack line) is replaced by
-- unknown_error, so secrets can never be persisted through a failing job.
create or replace function public.fail_marketplace_job(p_id bigint, p_token uuid, p_error_type text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_job public.jobs%rowtype; v_count integer;
begin
  select * into v_job from public.jobs where id = p_id and status = 'running' and lock_token = p_token for update;
  if not found then return false; end if;
  update public.jobs set status = case when attempts >= 5 then 'failed' else 'pending' end,
    available_at = case when attempts >= 5 then now() else now() + (least(300, 2 ^ attempts) * interval '1 second') end,
    locked_at = null, lock_token = null,
    last_error = case when p_error_type ~ '^[a-z][a-z0-9_]{0,63}$' then left(p_error_type, 64) else 'unknown_error' end
  where id = p_id;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

-- ---------------------------------------------------------------------------
-- Payload validators
-- ---------------------------------------------------------------------------

create or replace function public.marketplace_validate_notification_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Notification payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['body','link','title','type','userId']
    or jsonb_typeof(p_payload->'userId') <> 'string'
    or jsonb_typeof(p_payload->'type') <> 'string'
    or jsonb_typeof(p_payload->'title') <> 'string'
    or jsonb_typeof(p_payload->'body') <> 'string'
    or jsonb_typeof(p_payload->'link') <> 'string' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Notification fields are invalid';
  end if;
  -- Mirrors the notifications table checks exactly, so a queued job can never fail
  -- on a constraint the administrator could have been told about up front.
  if p_payload->>'userId' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or p_payload->>'type' !~ '^[a-z][a-z0-9_]{0,79}$'
    or char_length(public.marketplace_trim_text(p_payload->>'title')) not between 1 and 160
    or char_length(public.marketplace_trim_text(p_payload->>'body')) not between 1 and 500
    or p_payload->>'link' !~ '^/talent(/[a-zA-Z0-9_-]+)*([?][a-zA-Z0-9_=&.-]+)?$'
    or char_length(p_payload->>'link') > 500 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Notification fields are invalid';
  end if;
end;
$$;

create or replace function public.marketplace_validate_verification_decide_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Decision payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['caseId','decision','reason']
    or jsonb_typeof(p_payload->'caseId') <> 'string'
    or jsonb_typeof(p_payload->'decision') <> 'string'
    or (p_payload->'reason') is not null and jsonb_typeof(p_payload->'reason') not in ('string','null') then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Decision fields are invalid';
  end if;
  if p_payload->>'caseId' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or p_payload->>'decision' not in ('approved','rejected')
    or char_length(coalesce(public.marketplace_trim_text(p_payload->>'reason'), '')) > 1000
    or (p_payload->>'decision' = 'rejected'
      and char_length(coalesce(public.marketplace_trim_text(p_payload->>'reason'), '')) < 3) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Decision fields are invalid';
  end if;
end;
$$;

create or replace function public.marketplace_validate_verification_reset_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Reset payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['caseId','reason']
    or jsonb_typeof(p_payload->'caseId') <> 'string'
    or jsonb_typeof(p_payload->'reason') <> 'string'
    or p_payload->>'caseId' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or char_length(public.marketplace_trim_text(p_payload->>'reason')) not between 3 and 1000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Reset fields are invalid';
  end if;
end;
$$;

create or replace function public.marketplace_validate_portfolio_decide_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Decision payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['decision','itemId','reason']
    or jsonb_typeof(p_payload->'itemId') <> 'string'
    or jsonb_typeof(p_payload->'decision') <> 'string'
    or (p_payload->'reason') is not null and jsonb_typeof(p_payload->'reason') not in ('string','null') then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Decision fields are invalid';
  end if;
  if p_payload->>'itemId' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or p_payload->>'decision' not in ('approved','rejected')
    or char_length(coalesce(public.marketplace_trim_text(p_payload->>'reason'), '')) > 1000
    or (p_payload->>'decision' = 'rejected'
      and char_length(coalesce(public.marketplace_trim_text(p_payload->>'reason'), '')) < 3) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Decision fields are invalid';
  end if;
end;
$$;

create or replace function public.marketplace_validate_report_resolve_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Resolution payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['caseId','resolution','status']
    or jsonb_typeof(p_payload->'caseId') <> 'string'
    or jsonb_typeof(p_payload->'status') <> 'string'
    or jsonb_typeof(p_payload->'resolution') <> 'string'
    or p_payload->>'caseId' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or p_payload->>'status' not in ('resolved','dismissed')
    or char_length(public.marketplace_trim_text(p_payload->>'resolution')) not between 3 and 2000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Resolution fields are invalid';
  end if;
end;
$$;

create or replace function public.marketplace_validate_dispute_resolve_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Dispute payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['expectedVersion','outcome','requestId','resolution']
    or jsonb_typeof(p_payload->'requestId') <> 'string'
    or jsonb_typeof(p_payload->'outcome') <> 'string'
    or jsonb_typeof(p_payload->'resolution') <> 'string'
    or jsonb_typeof(p_payload->'expectedVersion') <> 'number'
    or p_payload->>'requestId' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or p_payload->>'outcome' not in ('cancel','resume')
    or p_payload->>'expectedVersion' !~ '^[1-9][0-9]{0,8}$'
    or char_length(public.marketplace_trim_text(p_payload->>'resolution')) not between 3 and 2000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Dispute fields are invalid';
  end if;
end;
$$;

create or replace function public.marketplace_validate_user_suspend_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Suspension payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['reason','userId']
    or jsonb_typeof(p_payload->'userId') <> 'string'
    or jsonb_typeof(p_payload->'reason') <> 'string'
    or p_payload->>'userId' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or char_length(public.marketplace_trim_text(p_payload->>'reason')) not between 3 and 1000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Suspension fields are invalid';
  end if;
end;
$$;

create or replace function public.marketplace_validate_job_requeue_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Requeue payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['jobId']
    or jsonb_typeof(p_payload->'jobId') <> 'number'
    or p_payload->>'jobId' !~ '^[1-9][0-9]{0,17}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Requeue fields are invalid';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Worker helpers: notification delivery and privacy export transitions
-- ---------------------------------------------------------------------------

-- The worker only ever delivers to a live, non-deleting account, and the delivery
-- is idempotent on the job's dedupe key, so a retry after a lost lock cannot send
-- a member two copies of the same notice.
create or replace function public.marketplace_worker_notification_insert(p_payload jsonb, p_dedupe_key text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_user public.marketplace_users%rowtype;
begin
  perform public.marketplace_validate_notification_payload(p_payload);
  if p_dedupe_key is null or char_length(public.marketplace_trim_text(p_dedupe_key)) not between 1 and 300 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: A notification dedupe key is required';
  end if;
  select * into v_user from public.marketplace_users where id = (p_payload->>'userId')::uuid for update;
  if not found or v_user.deletion_requested_at is not null or v_user.deletion_completed_at is not null then return false; end if;
  insert into public.notifications (user_id, type, title, body, link, dedupe_key)
  values (v_user.id, p_payload->>'type', public.marketplace_trim_text(p_payload->>'title'),
    public.marketplace_trim_text(p_payload->>'body'), p_payload->>'link', p_dedupe_key)
  on conflict (dedupe_key) do nothing;
  return true;
end;
$$;

create or replace function public.marketplace_privacy_export_begin(p_export_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_export public.privacy_exports%rowtype; v_user public.marketplace_users%rowtype;
begin
  if p_export_id is null then
    raise exception using errcode = 'P0001', message = 'invalid_submission: An export identifier is required';
  end if;
  select * into v_export from public.privacy_exports where id = p_export_id for update;
  if not found then raise exception using errcode = 'P0001', message = 'export_not_found: Export not found'; end if;
  if v_export.status in ('ready','expired','failed') then return jsonb_build_object('skipped', true, 'status', v_export.status); end if;
  select * into v_user from public.marketplace_users where id = v_export.user_id for update;
  if v_user.deletion_requested_at is not null or v_user.deletion_completed_at is not null then
    update public.privacy_exports set status = 'expired', expires_at = now() where id = v_export.id;
    return jsonb_build_object('skipped', true, 'status', 'expired');
  end if;
  update public.privacy_exports set status = 'running' where id = v_export.id returning * into v_export;
  return to_jsonb(v_export);
end;
$$;

create or replace function public.marketplace_privacy_export_finish(p_export_id uuid, p_error_type text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_export public.privacy_exports%rowtype; v_user public.marketplace_users%rowtype; v_error text;
begin
  if p_export_id is null then
    raise exception using errcode = 'P0001', message = 'invalid_submission: An export identifier is required';
  end if;
  select * into v_export from public.privacy_exports where id = p_export_id for update;
  if not found then raise exception using errcode = 'P0001', message = 'export_not_found: Export not found'; end if;
  if p_error_type is not null and p_error_type !~ '^[a-z][a-z0-9_]{0,63}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Export error type is invalid';
  end if;
  select * into v_user from public.marketplace_users where id = v_export.user_id for update;
  if v_user.deletion_requested_at is not null or v_user.deletion_completed_at is not null then
    update public.privacy_exports set status = 'expired', expires_at = now() where id = v_export.id returning * into v_export;
  elsif p_error_type is not null then
    v_error := case when p_error_type ~ '^[a-z][a-z0-9_]{0,63}$' then left(p_error_type, 64) else 'unknown_error' end;
    update public.privacy_exports set status = 'failed', error_type = v_error, completed_at = now() where id = v_export.id returning * into v_export;
  else
    update public.privacy_exports set status = 'ready', expires_at = now() + interval '7 days', completed_at = now(), error_type = null where id = v_export.id returning * into v_export;
  end if;
  return to_jsonb(v_export);
end;
$$;

-- ---------------------------------------------------------------------------
-- Moderator queues
--
-- Actor identity always arrives as p_actor from the Edge session; it is never read
-- from p_payload. The control validator pins p_route to the function's own name, so
-- an idempotency key recorded under one queue action cannot be replayed against
-- another.
-- ---------------------------------------------------------------------------

create or replace function public.marketplace_verification_decide(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_case public.verification_cases%rowtype; v_member public.marketplace_users%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_verification_decide');
  perform public.marketplace_validate_verification_decide_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  select * into v_member from public.marketplace_users where id = p_actor;
  if v_member.role not in ('moderator', 'admin') then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;
  select * into v_case from public.verification_cases where id = (p_payload->>'caseId')::uuid for update;
  if not found or v_case.status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Only pending verification can be decided';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  update public.verification_cases set status = (p_payload->>'decision')::public.verification_case_status,
    reviewed_by = p_actor, reviewed_at = now(),
    rejection_reason = case when p_payload->>'decision' = 'rejected' then public.marketplace_trim_text(p_payload->>'reason') else null end,
    updated_at = now()
    where id = v_case.id returning * into v_case;
  update public.marketplace_users set verification_status = (p_payload->>'decision')::public.verification_status, updated_at = now() where id = v_case.user_id;
  if v_case.status = 'rejected' and v_case.storage_path is not null then
    perform public.marketplace_enqueue_job('retention_delete',
      jsonb_build_object('bucket', 'verification-private', 'path', v_case.storage_path, 'deleteAfter', now() + interval '24 hours'),
      'verification_retention:' || v_case.id::text || ':' || extract(epoch from v_case.reviewed_at)::text,
      now() + interval '24 hours');
  end if;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'verification.' || v_case.status::text, 'verification_case', v_case.id::text,
    jsonb_build_object('reason', public.marketplace_trim_text(p_payload->>'reason')), p_correlation_id);
  perform public.marketplace_enqueue_job('notification',
    jsonb_build_object('userId', v_case.user_id, 'type', 'verification_decided', 'title', 'Verification reviewed',
      'body', 'Your identity verification status has changed.', 'link', '/talent/profile'),
    'verification_decided:' || v_case.id::text || ':' || v_case.status::text);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'verification', to_jsonb(v_case)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Decision fields are invalid';
end;
$$;

create or replace function public.marketplace_verification_reset(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_case public.verification_cases%rowtype; v_member public.marketplace_users%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_verification_reset');
  perform public.marketplace_validate_verification_reset_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  select * into v_member from public.marketplace_users where id = p_actor;
  if v_member.role not in ('moderator', 'admin') then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;
  select * into v_case from public.verification_cases where id = (p_payload->>'caseId')::uuid for update;
  if not found or v_case.status <> 'rejected' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Only rejected verification can be reset';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  update public.verification_cases set status = 'pending', reviewed_by = null, reviewed_at = null,
    rejection_reason = null, updated_at = now()
    where id = v_case.id returning * into v_case;
  update public.marketplace_users set verification_status = 'pending', updated_at = now() where id = v_case.user_id;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'verification.reset', 'verification_case', v_case.id::text,
    jsonb_build_object('reason', public.marketplace_trim_text(p_payload->>'reason')), p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'verification', to_jsonb(v_case)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.marketplace_portfolio_decide(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_item public.portfolio_items%rowtype; v_owner uuid; v_remaining integer;
  v_member public.marketplace_users%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_portfolio_decide');
  perform public.marketplace_validate_portfolio_decide_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  select * into v_member from public.marketplace_users where id = p_actor;
  if v_member.role not in ('moderator', 'admin') then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;
  select i.* into v_item from public.portfolio_items i join public.talent_profiles p on p.id = i.profile_id
    where i.id = (p_payload->>'itemId')::uuid for update of i;
  if not found or v_item.moderation_status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Only pending portfolio work can be decided';
  end if;
  select p.user_id into v_owner from public.talent_profiles p where p.id = v_item.profile_id;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  update public.portfolio_items set moderation_status = (p_payload->>'decision')::public.moderation_status, updated_at = now()
    where id = v_item.id returning * into v_item;
  select count(*) into v_remaining from public.portfolio_items
    where profile_id = v_item.profile_id and moderation_status = 'approved';
  if v_remaining = 0 then update public.talent_profiles set visibility = 'private', updated_at = now() where id = v_item.profile_id; end if;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'portfolio.' || v_item.moderation_status::text, 'portfolio_item', v_item.id::text,
    jsonb_build_object('reason', public.marketplace_trim_text(p_payload->>'reason')), p_correlation_id);
  perform public.marketplace_enqueue_job('notification',
    jsonb_build_object('userId', v_owner, 'type', 'portfolio_decided', 'title', 'Portfolio reviewed',
      'body', 'A moderator reviewed your portfolio item.', 'link', '/talent/profile'),
    'portfolio_decided:' || v_item.id::text || ':' || v_item.moderation_status::text);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'item', to_jsonb(v_item)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Decision fields are invalid';
end;
$$;

create or replace function public.marketplace_report_resolve(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_case public.moderation_cases%rowtype; v_member public.marketplace_users%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_report_resolve');
  perform public.marketplace_validate_report_resolve_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  select * into v_member from public.marketplace_users where id = p_actor;
  if v_member.role not in ('moderator', 'admin') then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;
  select * into v_case from public.moderation_cases where id = (p_payload->>'caseId')::uuid for update;
  if not found or v_case.status not in ('open', 'reviewing') then
    raise exception using errcode = 'P0001', message = 'invalid_transition: This report is already closed';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  update public.moderation_cases
    set status = (p_payload->>'status')::public.moderation_case_status,
      resolution = public.marketplace_trim_text(p_payload->>'resolution'),
      reviewed_by = p_actor, reviewed_at = now(), updated_at = now()
    where id = v_case.id returning * into v_case;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'report.' || v_case.status::text, 'moderation_case', v_case.id::text,
    jsonb_build_object('resolution', v_case.resolution), p_correlation_id);
  if v_case.reporter_id is not null then
    perform public.marketplace_enqueue_job('notification',
      jsonb_build_object('userId', v_case.reporter_id, 'type', 'report_decided', 'title', 'Report reviewed',
        'body', 'A moderator reviewed your report.', 'link', '/talent/privacy'),
      'report_decided:' || v_case.id::text);
  end if;
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'report', to_jsonb(v_case)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.marketplace_admin_dispute_resolve(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_request public.requests%rowtype; v_next public.request_status; v_user_id uuid;
  v_member public.marketplace_users%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_admin_dispute_resolve');
  perform public.marketplace_validate_dispute_resolve_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  select * into v_member from public.marketplace_users where id = p_actor;
  if v_member.role not in ('moderator', 'admin') then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: The request was not found'; end if;
  if v_request.version <> (p_payload->>'expectedVersion')::integer then
    raise exception using errcode = 'P0001', message = 'version_conflict: The dispute changed before resolution';
  end if;
  if v_request.status <> 'disputed' or v_request.disputed_from is null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: This request is not disputing work';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  v_next := case when p_payload->>'outcome' = 'resume' then v_request.disputed_from else 'cancelled'::public.request_status end;
  update public.requests set status = v_next, disputed_from = null, version = version + 1, updated_at = now()
    where id = v_request.id returning * into v_request;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'dispute.' || (p_payload->>'outcome'), 'request', v_request.id::text,
    jsonb_build_object('resolution', public.marketplace_trim_text(p_payload->>'resolution')), p_correlation_id);
  for v_user_id in select unnest(array[v_request.sender_id, v_request.recipient_user_id]) loop
    perform public.marketplace_enqueue_job('notification',
      jsonb_build_object('userId', v_user_id, 'type', 'dispute_decided', 'title', 'Dispute reviewed',
        'body', 'A moderator resolved the collaboration dispute.', 'link', '/talent/requests'),
      'dispute_decided:' || v_request.id::text || ':' || v_user_id::text || ':' || v_request.version::text);
  end loop;
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'request', to_jsonb(v_request)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Dispute fields are invalid';
end;
$$;

create or replace function public.marketplace_user_suspend(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_user public.marketplace_users%rowtype; v_actor public.marketplace_users%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_user_suspend');
  perform public.marketplace_validate_user_suspend_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  select * into v_actor from public.marketplace_users where id = p_actor;
  if v_actor.role <> 'admin' then
    raise exception using errcode = 'P0001', message = 'forbidden: Administrator access is required';
  end if;
  select * into v_user from public.marketplace_users where id = (p_payload->>'userId')::uuid for update;
  if not found or v_user.id = p_actor then
    raise exception using errcode = 'P0001', message = 'not_found: The account was not found';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  update public.marketplace_users
    set suspended_at = coalesce(suspended_at, now()), sessions_revoked_at = now(), updated_at = now()
    where id = v_user.id returning * into v_user;
  update public.talent_profiles set visibility = 'suspended', updated_at = now() where user_id = v_user.id;
  update public.briefs set status = 'closed', updated_at = now() where owner_id = v_user.id and status = 'published';
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'user.suspend', 'marketplace_user', v_user.id::text,
    jsonb_build_object('reason', public.marketplace_trim_text(p_payload->>'reason')), p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'user', to_jsonb(v_user)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

-- An administrator notice is queued, not written inline: the delivery itself stays
-- on the durable worker path so the suppression and dedupe rules are identical to
-- every other notification.
create or replace function public.marketplace_admin_notification_create(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_job public.jobs%rowtype; v_actor public.marketplace_users%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_admin_notification_create');
  perform public.marketplace_validate_notification_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  select * into v_actor from public.marketplace_users where id = p_actor;
  if v_actor.role <> 'admin' then
    raise exception using errcode = 'P0001', message = 'forbidden: Administrator access is required';
  end if;
  if not exists (select 1 from public.marketplace_users where id = (p_payload->>'userId')::uuid) then
    raise exception using errcode = 'P0001', message = 'not_found: The recipient was not found';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  insert into public.jobs (type, payload) values ('notification', p_payload) returning * into v_job;
  update public.jobs set dedupe_key = 'admin:' || v_job.id::text where id = v_job.id returning * into v_job;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'job.enqueue', 'job', v_job.id::text,
    jsonb_build_object('recipientId', p_payload->>'userId'), p_correlation_id);
  v_result := jsonb_build_object('status', 202, 'body', jsonb_build_object('ok', true, 'job', to_jsonb(v_job)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.marketplace_admin_job_requeue(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb; v_job public.jobs%rowtype; v_actor public.marketplace_users%rowtype;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_admin_job_requeue');
  perform public.marketplace_validate_job_requeue_payload(p_payload);
  perform public.marketplace_require_verified(p_actor);
  select * into v_actor from public.marketplace_users where id = p_actor;
  if v_actor.role <> 'admin' then
    raise exception using errcode = 'P0001', message = 'forbidden: Administrator access is required';
  end if;
  select * into v_job from public.jobs where id = (p_payload->>'jobId')::bigint for update;
  if not found or v_job.status <> 'failed' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Only failed jobs can be requeued';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  update public.jobs set status = 'pending', attempts = 0, available_at = now(), locked_at = null,
    lock_token = null, last_error = null, completed_at = null
    where id = v_job.id returning * into v_job;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
  values (p_actor, 'job.requeue', 'job', v_job.id::text, p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'job', to_jsonb(v_job)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- Opt-in scheduling
--
-- The worker keeps platform JWT verification on and then requires the bearer to be the service
-- key injected into its own environment, so only a service-grade credential can drive a batch.
-- This function only exists for deployments that want the platform cron to drive it.
-- It refuses until both Vault secrets exist, and refuses when pg_net is absent so
-- a schedule can never be created whose command is guaranteed to fail every
-- minute. Re-running it replaces the previous schedule.
-- ---------------------------------------------------------------------------

create or replace function public.marketplace_schedule_worker()
returns void language plpgsql security definer set search_path = '' as $$
declare v_existing bigint;
begin
  if not exists (select 1 from vault.decrypted_secrets where name = 'MARKETPLACE_WORKER_URL')
    or not exists (select 1 from vault.decrypted_secrets where name = 'MARKETPLACE_WORKER_SERVICE_KEY') then
    raise exception using errcode = 'P0001', message = 'worker_secrets_missing: Store the worker URL and service key in Vault first';
  end if;
  if not exists (select 1 from pg_catalog.pg_extension where extname = 'pg_net') then
    raise exception using errcode = 'P0001', message = 'worker_transport_missing: pg_net is not installed on this project';
  end if;
  select jobid into v_existing from cron.job where jobname = 'marketplace-worker';
  if found then
    perform cron.unschedule(v_existing);
  end if;
  perform cron.schedule(
    'marketplace-worker',
    '* * * * *',
    $command$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'MARKETPLACE_WORKER_URL'),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'MARKETPLACE_WORKER_SERVICE_KEY')
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 30000
      );
    $command$
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Function grants: callable only by the service role behind the Edge API and the
-- worker. Nothing here is reachable from anon or authenticated.
-- ---------------------------------------------------------------------------

revoke all on function public.claim_marketplace_job(uuid),
  public.complete_marketplace_job(bigint,uuid),
  public.defer_marketplace_job(bigint,uuid,timestamptz),
  public.fail_marketplace_job(bigint,uuid,text),
  public.marketplace_validate_notification_payload(jsonb),
  public.marketplace_validate_verification_decide_payload(jsonb),
  public.marketplace_validate_verification_reset_payload(jsonb),
  public.marketplace_validate_portfolio_decide_payload(jsonb),
  public.marketplace_validate_report_resolve_payload(jsonb),
  public.marketplace_validate_dispute_resolve_payload(jsonb),
  public.marketplace_validate_user_suspend_payload(jsonb),
  public.marketplace_validate_job_requeue_payload(jsonb),
  public.marketplace_worker_notification_insert(jsonb,text),
  public.marketplace_privacy_export_begin(uuid),
  public.marketplace_privacy_export_finish(uuid,text),
  public.marketplace_verification_decide(uuid,text,text,text,jsonb,text),
  public.marketplace_verification_reset(uuid,text,text,text,jsonb,text),
  public.marketplace_portfolio_decide(uuid,text,text,text,jsonb,text),
  public.marketplace_report_resolve(uuid,text,text,text,jsonb,text),
  public.marketplace_admin_dispute_resolve(uuid,text,text,text,jsonb,text),
  public.marketplace_user_suspend(uuid,text,text,text,jsonb,text),
  public.marketplace_admin_notification_create(uuid,text,text,text,jsonb,text),
  public.marketplace_admin_job_requeue(uuid,text,text,text,jsonb,text),
  public.marketplace_schedule_worker()
  from public, anon, authenticated;

grant execute on function public.claim_marketplace_job(uuid),
  public.complete_marketplace_job(bigint,uuid),
  public.defer_marketplace_job(bigint,uuid,timestamptz),
  public.fail_marketplace_job(bigint,uuid,text),
  public.marketplace_validate_notification_payload(jsonb),
  public.marketplace_validate_verification_decide_payload(jsonb),
  public.marketplace_validate_verification_reset_payload(jsonb),
  public.marketplace_validate_portfolio_decide_payload(jsonb),
  public.marketplace_validate_report_resolve_payload(jsonb),
  public.marketplace_validate_dispute_resolve_payload(jsonb),
  public.marketplace_validate_user_suspend_payload(jsonb),
  public.marketplace_validate_job_requeue_payload(jsonb),
  public.marketplace_worker_notification_insert(jsonb,text),
  public.marketplace_privacy_export_begin(uuid),
  public.marketplace_privacy_export_finish(uuid,text),
  public.marketplace_verification_decide(uuid,text,text,text,jsonb,text),
  public.marketplace_verification_reset(uuid,text,text,text,jsonb,text),
  public.marketplace_portfolio_decide(uuid,text,text,text,jsonb,text),
  public.marketplace_report_resolve(uuid,text,text,text,jsonb,text),
  public.marketplace_admin_dispute_resolve(uuid,text,text,text,jsonb,text),
  public.marketplace_user_suspend(uuid,text,text,text,jsonb,text),
  public.marketplace_admin_notification_create(uuid,text,text,text,jsonb,text),
  public.marketplace_admin_job_requeue(uuid,text,text,text,jsonb,text),
  public.marketplace_schedule_worker()
  to service_role;
