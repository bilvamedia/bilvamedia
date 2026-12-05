-- Task 11: trust controls. Reviews, moderated corrections, reports (moderation cases).
-- `blocks` already ships in 0006_briefs.sql and its message/request enforcement in
-- 0007_collaboration.sql; this migration only adds the trust write path.

create type public.review_status as enum ('published','hidden');
create type public.review_correction_status as enum ('pending','approved','rejected');
create type public.moderation_case_status as enum ('open','reviewing','resolved','dismissed');

create table public.reviews (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.requests(id) on delete restrict,
  author_id uuid not null references public.marketplace_users(id) on delete restrict,
  subject_user_id uuid not null references public.marketplace_users(id) on delete restrict,
  rating integer not null check (rating between 1 and 5),
  comment text not null check (char_length(comment) between 1 and 2000),
  status public.review_status not null default 'published',
  version integer not null default 1 check (version >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint reviews_request_author unique (request_id, author_id),
  check (author_id <> subject_user_id)
);

create table public.review_versions (
  id bigint generated always as identity primary key,
  review_id uuid not null references public.reviews(id) on delete cascade,
  version integer not null check (version >= 1),
  rating integer not null check (rating between 1 and 5),
  comment text not null check (char_length(comment) between 1 and 2000),
  created_at timestamptz not null default now(),
  unique (review_id, version)
);

create table public.review_corrections (
  id uuid primary key default gen_random_uuid(),
  review_id uuid not null references public.reviews(id) on delete restrict,
  requested_by uuid not null references public.marketplace_users(id) on delete restrict,
  proposed_rating integer not null check (proposed_rating between 1 and 5),
  proposed_comment text not null check (char_length(proposed_comment) between 1 and 2000),
  status public.review_correction_status not null default 'pending',
  reason text,
  reviewed_by uuid references public.marketplace_users(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.moderation_cases (
  id uuid primary key default gen_random_uuid(),
  subject_type text not null check (subject_type in ('profile','portfolio_item','brief','message','request','review')),
  subject_id uuid not null,
  reporter_id uuid references public.marketplace_users(id) on delete set null,
  reason text not null check (char_length(reason) between 1 and 120),
  details text not null default '' check (char_length(details) <= 4000),
  status public.moderation_case_status not null default 'open',
  resolution text,
  reviewed_by uuid references public.marketplace_users(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.reviews enable row level security;
alter table public.review_versions enable row level security;
alter table public.review_corrections enable row level security;
alter table public.moderation_cases enable row level security;

revoke all on public.reviews, public.review_versions, public.review_corrections, public.moderation_cases
  from public, anon, authenticated;
grant all on public.reviews, public.review_versions, public.review_corrections, public.moderation_cases
  to service_role;

create index reviews_subject_idx on public.reviews (subject_user_id, status, created_at desc);
create index reviews_request_idx on public.reviews (request_id, status);
create unique index one_pending_review_correction on public.review_corrections (review_id) where status = 'pending';
create index correction_queue_idx on public.review_corrections (status, created_at);
create unique index one_open_report_per_subject on public.moderation_cases (reporter_id, subject_type, subject_id)
  where status in ('open','reviewing');
create index moderation_queue_idx on public.moderation_cases (status, created_at);

-- Strict payload gates: every ::uuid / ::integer / ::enum cast below is fed only by values
-- these functions have already shape-validated, so hostile payloads raise invalid_submission
-- (422) instead of Postgres 22P02.
create function public.marketplace_validate_review_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[]; v_rating numeric;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Review payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['comment','rating','requestId']
    or jsonb_typeof(p_payload->'requestId') <> 'string'
    or jsonb_typeof(p_payload->'comment') <> 'string'
    or jsonb_typeof(p_payload->'rating') <> 'number' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Review fields are invalid';
  end if;
  v_rating := (p_payload->'rating')::numeric;
  if (p_payload->>'requestId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or v_rating <> trunc(v_rating) or v_rating not between 1 and 5
    or char_length(public.marketplace_trim_text(p_payload->>'comment')) not between 1 and 2000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Review fields are invalid';
  end if;
end;
$$;

create function public.marketplace_validate_review_correction_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[]; v_rating numeric;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Correction payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['comment','rating','reviewId']
    or jsonb_typeof(p_payload->'reviewId') <> 'string'
    or jsonb_typeof(p_payload->'comment') <> 'string'
    or jsonb_typeof(p_payload->'rating') <> 'number' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Correction fields are invalid';
  end if;
  v_rating := (p_payload->'rating')::numeric;
  if (p_payload->>'reviewId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or v_rating <> trunc(v_rating) or v_rating not between 1 and 5
    or char_length(public.marketplace_trim_text(p_payload->>'comment')) not between 1 and 2000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Correction fields are invalid';
  end if;
end;
$$;

create function public.marketplace_validate_review_decision_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Decision payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['correctionId','decision','reason']
    or jsonb_typeof(p_payload->'correctionId') <> 'string'
    or jsonb_typeof(p_payload->'decision') <> 'string'
    or (p_payload->'reason') is not null and jsonb_typeof(p_payload->'reason') not in ('string','null') then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Decision fields are invalid';
  end if;
  if (p_payload->>'correctionId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or p_payload->>'decision' not in ('approved','rejected')
    or char_length(coalesce(public.marketplace_trim_text(p_payload->>'reason'), '')) > 1000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Decision fields are invalid';
  end if;
end;
$$;

create function public.marketplace_validate_report_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Report payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['details','reason','subjectId','subjectType']
    or jsonb_typeof(p_payload->'subjectId') <> 'string'
    or jsonb_typeof(p_payload->'subjectType') <> 'string'
    or jsonb_typeof(p_payload->'reason') <> 'string'
    or jsonb_typeof(p_payload->'details') <> 'string' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Report fields are invalid';
  end if;
  if (p_payload->>'subjectId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or p_payload->>'subjectType' not in ('profile','portfolio_item','brief','message','request','review')
    or p_payload->>'reason' not in ('misrepresentation','unsafe_content','harassment','payment_scam','rights_violation','other')
    or char_length(p_payload->>'details') > 4000 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Report fields are invalid';
  end if;
end;
$$;

create function public.marketplace_validate_block_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Block payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['action','blockedUserId']
    or jsonb_typeof(p_payload->'blockedUserId') <> 'string'
    or jsonb_typeof(p_payload->'action') <> 'string' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Block fields are invalid';
  end if;
  if (p_payload->>'blockedUserId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or p_payload->>'action' not in ('create','remove') then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Block fields are invalid';
  end if;
end;
$$;

-- The shared discovery rule: verified actor, public target profile, verified owner, no block in
-- either direction. Deliberately the same shape as marketplace_public_profile_visible (0006:85-100),
-- which the profile and portfolio read policies apply to third parties (0001:349/357/365), except that
-- it carries no owner branch: a member whose profile is not public still reads their own row through
-- "users read own profile" (0001:345-346) while their review wall stays empty. Owner self-access to
-- the wall is not granted here; Task 11A decides it as part of the privacy export, and
-- tests/marketplace-trust.test.mjs pins the current behaviour.
create function public.marketplace_profile_visible_to(p_actor uuid, p_profile uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.marketplace_is_verified(p_actor)
    and exists (
      select 1 from public.talent_profiles p
      where p.id = p_profile and p.visibility = 'public'
        and public.marketplace_is_verified(p.user_id)
        and not exists (
          select 1 from public.blocks b
          where (b.blocker_id = p_actor and b.blocked_id = p.user_id)
            or (b.blocker_id = p.user_id and b.blocked_id = p_actor)
        )
    );
$$;

create function public.marketplace_public_reviews(p_actor uuid, p_subject_user uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_subject_visible boolean;
  v_result jsonb;
begin
  -- The subject is the same for every row of the wall, so its visibility resolves once here
  -- instead of once per review. talent_profiles.user_id is unique (0001:42), so the subject side
  -- is at most one row and a subject with no profile still yields the empty wall the join gave.
  select public.marketplace_profile_visible_to(p_actor, s.id) into v_subject_visible
  from public.talent_profiles s where s.user_id = p_subject_user;
  if not coalesce(v_subject_visible, false) then return '[]'::jsonb; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', wall.id, 'authorProfileId', wall.author_profile_id, 'authorName', wall.author_name,
    'rating', wall.rating, 'comment', wall.comment, 'version', wall.version,
    'createdAt', wall.created_at
  ) order by wall.created_at desc, wall.id desc), '[]'::jsonb) into v_result
  from (
    select r.id, a.id as author_profile_id, a.headline as author_name, r.rating, r.comment,
      r.version, r.created_at
    from public.reviews r
    join public.talent_profiles a on a.user_id = r.author_id
    where r.subject_user_id = p_subject_user and r.status = 'published'
      and public.marketplace_profile_visible_to(p_actor, a.id)
    order by r.created_at desc, r.id desc
    limit 100
  ) wall;
  return v_result;
end;
$$;

-- Report targets additionally accept their own owners and participants; anything the actor cannot
-- see under the discovery rule above answers false, which callers render as 404 rather than a leak.
create function public.marketplace_report_subject_visible(p_actor uuid, p_type text, p_id uuid)
returns boolean language plpgsql stable security definer set search_path = '' as $$
begin
  return case p_type
    when 'profile' then exists (
      select 1 from public.talent_profiles p where p.id = p_id
        and (p.user_id = p_actor or public.marketplace_profile_visible_to(p_actor, p.id))
    )
    when 'portfolio_item' then exists (
      select 1 from public.portfolio_items i join public.talent_profiles p on p.id = i.profile_id
      where i.id = p_id and (p.user_id = p_actor or (i.moderation_status = 'approved'
        and public.marketplace_profile_visible_to(p_actor, p.id)))
    )
    when 'brief' then exists (
      select 1 from public.briefs b where b.id = p_id and (b.owner_id = p_actor or (
        public.marketplace_is_verified(p_actor) and b.status = 'published'
        and public.marketplace_is_verified(b.owner_id)
        and (b.visibility = 'verified' or exists (
          select 1 from public.brief_invites i where i.brief_id = b.id and i.user_id = p_actor
        ))
      ))
    )
    when 'message' then exists (
      select 1 from public.messages m join public.conversations c on c.id = m.conversation_id
      join public.requests r on r.id = c.request_id
      where m.id = p_id and (r.sender_id = p_actor or r.recipient_user_id = p_actor)
    )
    when 'request' then exists (
      select 1 from public.requests r where r.id = p_id and (r.sender_id = p_actor or r.recipient_user_id = p_actor)
    )
    when 'review' then exists (
      select 1 from public.reviews v where v.id = p_id and (
        v.author_id = p_actor or v.subject_user_id = p_actor or (
          v.status = 'published'
          and exists (
            select 1 from public.talent_profiles sp where sp.user_id = v.subject_user_id
              and public.marketplace_profile_visible_to(p_actor, sp.id)
          )
          and exists (
            select 1 from public.talent_profiles ap where ap.user_id = v.author_id
              and public.marketplace_profile_visible_to(p_actor, ap.id)
          )
        )
      )
    )
    else false
  end;
end;
$$;

-- A review locks its collaboration permanently: participants only, completed only, one per author.
create function public.marketplace_review_create(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_review public.reviews%rowtype;
  v_peer uuid;
  v_subject uuid;
  v_lock_first uuid;
  v_lock_second uuid;
  v_result jsonb;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_review_create');
  perform public.marketplace_validate_review_payload(p_payload);
  -- Lowest id first, as marketplace_request_create does (0007:263-270). The insert below takes
  -- a FOR KEY SHARE on the subject membership through the reviews_subject_user_id_fkey, and it
  -- takes it after the request row, so two members reviewing one collaboration at once held
  -- their own membership, waited on the same request, and deadlocked against each other's
  -- key-share. Sender and recipient are never updated by any migration, so the counterparty can
  -- be read without a lock purely to order the pair; the subject that is inserted is re-derived
  -- from the locked request row below.
  select case when r.sender_id = p_actor then r.recipient_user_id else r.sender_id end
    into v_peer
  from public.requests r
  where r.id = (p_payload->>'requestId')::uuid
    and (r.sender_id = p_actor or r.recipient_user_id = p_actor);
  -- Authorization happens before any lock is taken: a caller who cannot clear this gate must not be
  -- able to make another member's row wait behind the pair below.
  select * into v_member from public.marketplace_users where id = p_actor;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select least(p_actor, coalesce(v_peer, p_actor)), greatest(p_actor, coalesce(v_peer, p_actor))
    into v_lock_first, v_lock_second;
  perform id from public.marketplace_users where id = v_lock_first for update;
  perform id from public.marketplace_users where id = v_lock_second for update;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found or (v_request.sender_id <> p_actor and v_request.recipient_user_id <> p_actor) then
    raise exception using errcode = 'P0001', message = 'request_not_found: The request was not found';
  end if;
  if v_request.status <> 'completed' then
    raise exception using errcode = 'P0001', message = 'collaboration_incomplete: Reviews unlock after completion';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  v_subject := case when v_request.sender_id = p_actor then v_request.recipient_user_id else v_request.sender_id end;
  insert into public.reviews (request_id, author_id, subject_user_id, rating, comment)
    values (v_request.id, p_actor, v_subject, (p_payload->'rating')::integer,
      public.marketplace_trim_text(p_payload->>'comment'))
    returning * into v_review;
  insert into public.review_versions (review_id, version, rating, comment)
    values (v_review.id, v_review.version, v_review.rating, v_review.comment);
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'review.create', 'review', v_review.id::text,
      jsonb_build_object('requestId', v_request.id, 'rating', v_review.rating), p_correlation_id);
  insert into public.analytics_events (actor_id, name, properties)
    values (p_actor, 'review_created', jsonb_build_object('requestId', v_request.id, 'rating', v_review.rating));
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'review', to_jsonb(v_review)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception
  when unique_violation then
    if sqlerrm like '%reviews_request_author%' then
      raise exception using errcode = 'P0001', message = 'review_exists: You already reviewed this collaboration';
    end if;
    raise;
  when data_exception or check_violation or not_null_violation then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Review fields are invalid';
end;
$$;

create function public.marketplace_report_create(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_case public.moderation_cases%rowtype;
  v_moderator uuid;
  v_result jsonb;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_report_create');
  perform public.marketplace_validate_report_payload(p_payload);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  if not public.marketplace_report_subject_visible(p_actor, p_payload->>'subjectType', (p_payload->>'subjectId')::uuid) then
    raise exception using errcode = 'P0001', message = 'not_found: The reported item was not found';
  end if;
  insert into public.moderation_cases (subject_type, subject_id, reporter_id, reason, details)
    values (p_payload->>'subjectType', (p_payload->>'subjectId')::uuid, p_actor, p_payload->>'reason',
      p_payload->>'details')
    returning * into v_case;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'report.create', 'moderation_case', v_case.id::text,
      jsonb_build_object('subjectType', v_case.subject_type, 'reason', v_case.reason), p_correlation_id);
  insert into public.analytics_events (actor_id, name, properties)
    values (p_actor, 'report_created', jsonb_build_object('subjectType', v_case.subject_type, 'reason', v_case.reason));
  for v_moderator in select id from public.marketplace_users where role in ('moderator','admin')
    and suspended_at is null and deletion_requested_at is null and deletion_completed_at is null loop
    perform public.marketplace_enqueue_job('notification',
      jsonb_build_object('userId', v_moderator, 'type', 'report_received', 'title', 'New report to review',
        'body', 'A member submitted a marketplace report.', 'link', '/talent/admin?queue=reports'),
      'report_received:' || v_case.id::text || ':' || v_moderator::text);
  end loop;
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'report', to_jsonb(v_case)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when unique_violation then
  if sqlerrm like '%one_open_report_per_subject%' then
    raise exception using errcode = 'P0001', message = 'report_exists: You already have an open report for this item';
  end if;
  raise;
end;
$$;

-- blocks ships since 0006_briefs.sql; this is only the guarded write path. Enforcement on
-- request creation and message send stays in 0007_collaboration.sql untouched.
create function public.marketplace_block_write(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_target uuid;
  v_action text;
  v_lock_first uuid;
  v_lock_second uuid;
  v_created boolean := false;
  v_result jsonb;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_block_write');
  perform public.marketplace_validate_block_payload(p_payload);
  v_target := (p_payload->>'blockedUserId')::uuid;
  v_action := p_payload->>'action';
  if v_target = p_actor then
    raise exception using errcode = 'P0001', message = 'invalid_submission: You cannot block yourself';
  end if;
  -- The target comes straight from the payload, so the actor is authorized before any lock is taken:
  -- an unverified or absent membership row must not be able to make a real member's row wait.
  select * into v_member from public.marketplace_users where id = p_actor;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  -- Lowest id first: both blocks columns reference marketplace_users (0006:69-70), so the insert
  -- takes a FOR KEY SHARE on the target membership while this function holds only the actor row
  -- FOR UPDATE. Two members blocking each other at the same time therefore deadlocked. Locking a
  -- target that does not exist simply locks nothing, so the not_found message below keeps its
  -- existing precedence.
  select least(p_actor, v_target), greatest(p_actor, v_target)
    into v_lock_first, v_lock_second;
  perform id from public.marketplace_users where id = v_lock_first for update;
  perform id from public.marketplace_users where id = v_lock_second for update;
  if not exists (select 1 from public.marketplace_users where id = v_target) then
    raise exception using errcode = 'P0001', message = 'not_found: The account was not found';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  if v_action = 'create' then
    insert into public.blocks (blocker_id, blocked_id) values (p_actor, v_target)
      on conflict (blocker_id, blocked_id) do nothing returning true into v_created;
  else
    delete from public.blocks where blocker_id = p_actor and blocked_id = v_target;
  end if;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'block.' || v_action, 'marketplace_user', v_target::text, p_correlation_id);
  if v_created then
    insert into public.analytics_events (actor_id, name, properties)
      values (p_actor, 'block_created', jsonb_build_object('blockedUserId', v_target));
  end if;
  v_result := jsonb_build_object('status', case when v_action = 'create' then 201 else 200 end,
    'body', jsonb_build_object('ok', true));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

create function public.marketplace_review_correction_request(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_review public.reviews%rowtype;
  v_correction public.review_corrections%rowtype;
  v_moderator uuid;
  v_result jsonb;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_review_correction_request');
  perform public.marketplace_validate_review_correction_payload(p_payload);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_review from public.reviews where id = (p_payload->>'reviewId')::uuid for update;
  if not found or v_review.author_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'not_found: The review was not found';
  end if;
  if v_review.status <> 'published' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: A hidden review cannot be edited';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  insert into public.review_corrections (review_id, requested_by, proposed_rating, proposed_comment)
    values (v_review.id, p_actor, (p_payload->'rating')::integer,
      public.marketplace_trim_text(p_payload->>'comment'))
    returning * into v_correction;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'review.correction_request', 'review', v_review.id::text,
      jsonb_build_object('correctionId', v_correction.id), p_correlation_id);
  for v_moderator in select id from public.marketplace_users where role in ('moderator','admin')
    and suspended_at is null and deletion_requested_at is null and deletion_completed_at is null loop
    perform public.marketplace_enqueue_job('notification',
      jsonb_build_object('userId', v_moderator, 'type', 'review_correction', 'title', 'Review correction requested',
        'body', 'A member requested a moderated review correction.', 'link', '/talent/admin?queue=corrections'),
      'review_correction:' || v_correction.id::text || ':' || v_moderator::text);
  end loop;
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'correction', to_jsonb(v_correction)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when unique_violation then
  if sqlerrm like '%one_pending_review_correction%' then
    raise exception using errcode = 'P0001', message = 'correction_pending: A correction is already awaiting review';
  end if;
  raise;
end;
$$;

create function public.marketplace_review_correction_decide(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_correction_id uuid;
  v_correction public.review_corrections%rowtype;
  v_review public.reviews%rowtype;
  v_result jsonb;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_review_correction_decide');
  perform public.marketplace_validate_review_decision_payload(p_payload);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  if v_member.role not in ('moderator','admin') then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;
  -- Locks follow the review-correction-request order (users, then reviews, then corrections);
  -- taking the child row first would invert it and deadlock a concurrent request and decision.
  v_correction_id := (p_payload->>'correctionId')::uuid;
  select * into v_correction from public.review_corrections where id = v_correction_id;
  if not found then
    raise exception using errcode = 'P0001', message = 'not_found: The pending correction was not found';
  end if;
  select * into v_review from public.reviews where id = v_correction.review_id for update;
  select * into v_correction from public.review_corrections where id = v_correction_id for update;
  if not found or v_correction.status <> 'pending' then
    raise exception using errcode = 'P0001', message = 'not_found: The pending correction was not found';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  update public.review_corrections
    set status = (p_payload->>'decision')::public.review_correction_status,
      reason = public.marketplace_trim_text(p_payload->>'reason'),
      reviewed_by = p_actor, reviewed_at = now()
    where id = v_correction.id returning * into v_correction;
  if v_correction.status = 'approved' then
    update public.reviews
      set rating = v_correction.proposed_rating, comment = v_correction.proposed_comment,
        version = version + 1, updated_at = now()
      where id = v_review.id returning * into v_review;
    insert into public.review_versions (review_id, version, rating, comment)
      values (v_review.id, v_review.version, v_review.rating, v_review.comment);
  end if;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'review.correction.' || v_correction.status::text, 'review', v_review.id::text,
      jsonb_build_object('correctionId', v_correction.id, 'reason', v_correction.reason), p_correlation_id);
  perform public.marketplace_enqueue_job('notification',
    jsonb_build_object('userId', v_correction.requested_by, 'type', 'review_correction_decided',
      'title', 'Review correction reviewed', 'body', 'A moderator decided your review correction request.',
      'link', '/talent/requests'), 'review_correction_decided:' || v_correction.id::text);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true,
    'correction', to_jsonb(v_correction), 'review', to_jsonb(v_review)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Decision fields are invalid';
end;
$$;

revoke all on function public.marketplace_validate_review_payload(jsonb),
  public.marketplace_validate_review_correction_payload(jsonb),
  public.marketplace_validate_review_decision_payload(jsonb),
  public.marketplace_validate_report_payload(jsonb),
  public.marketplace_validate_block_payload(jsonb),
  public.marketplace_profile_visible_to(uuid,uuid),
  public.marketplace_public_reviews(uuid,uuid),
  public.marketplace_report_subject_visible(uuid,text,uuid),
  public.marketplace_review_create(uuid,text,text,text,jsonb,text),
  public.marketplace_report_create(uuid,text,text,text,jsonb,text),
  public.marketplace_block_write(uuid,text,text,text,jsonb,text),
  public.marketplace_review_correction_request(uuid,text,text,text,jsonb,text),
  public.marketplace_review_correction_decide(uuid,text,text,text,jsonb,text)
  from public, anon, authenticated;
grant execute on function public.marketplace_validate_review_payload(jsonb),
  public.marketplace_validate_review_correction_payload(jsonb),
  public.marketplace_validate_review_decision_payload(jsonb),
  public.marketplace_validate_report_payload(jsonb),
  public.marketplace_validate_block_payload(jsonb),
  public.marketplace_profile_visible_to(uuid,uuid),
  public.marketplace_public_reviews(uuid,uuid),
  public.marketplace_report_subject_visible(uuid,text,uuid),
  public.marketplace_review_create(uuid,text,text,text,jsonb,text),
  public.marketplace_report_create(uuid,text,text,text,jsonb,text),
  public.marketplace_block_write(uuid,text,text,text,jsonb,text),
  public.marketplace_review_correction_request(uuid,text,text,text,jsonb,text),
  public.marketplace_review_correction_decide(uuid,text,text,text,jsonb,text)
  to service_role;
