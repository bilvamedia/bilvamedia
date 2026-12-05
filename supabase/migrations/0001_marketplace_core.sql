create type public.marketplace_role as enum ('member', 'moderator', 'admin');
create type public.verification_status as enum ('pending', 'approved', 'rejected');
create type public.collaboration_mode as enum ('skill_exchange', 'barter', 'paid');
create type public.profile_visibility as enum ('private', 'pending', 'public', 'suspended');
create type public.availability_status as enum ('available', 'limited', 'unavailable');
create type public.brief_visibility as enum ('invite_only', 'verified');
create type public.brief_status as enum ('draft', 'published', 'closed');

create table public.marketplace_users (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  locale text not null default 'en-IN',
  role public.marketplace_role not null default 'member',
  verification_status public.verification_status not null default 'pending',
  adult_attested_at timestamptz,
  adult_policy_version text,
  invited_at timestamptz,
  suspended_at timestamptz,
  sessions_revoked_at timestamptz,
  deletion_requested_at timestamptz,
  deletion_completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.roles (
  id text primary key,
  label text not null,
  description text not null,
  active boolean not null default true
);

create table public.skills (
  id text primary key,
  role_id text not null references public.roles(id) on delete restrict,
  label text not null,
  active boolean not null default true
);

create table public.talent_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references public.marketplace_users(id) on delete cascade,
  slug text not null unique check (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  headline text not null check (char_length(headline) between 1 and 120),
  bio text not null check (char_length(bio) between 1 and 2000),
  city text not null check (char_length(city) between 1 and 100),
  languages text[] not null check (cardinality(languages) between 1 and 10),
  collaboration_modes public.collaboration_mode[] not null check (cardinality(collaboration_modes) between 1 and 3),
  availability text not null check (char_length(availability) between 1 and 500),
  availability_status public.availability_status not null default 'limited',
  visibility public.profile_visibility not null default 'private',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.profile_roles (
  profile_id uuid not null references public.talent_profiles(id) on delete cascade,
  role_id text not null references public.roles(id) on delete restrict,
  primary key (profile_id, role_id)
);

create table public.profile_skills (
  profile_id uuid not null references public.talent_profiles(id) on delete cascade,
  skill_id text not null references public.skills(id) on delete restrict,
  primary key (profile_id, skill_id)
);

create table public.briefs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.marketplace_users(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 140),
  description text not null check (char_length(description) between 1 and 3000),
  role_ids text[] not null check (cardinality(role_ids) between 1 and 8),
  skill_ids text[] not null check (cardinality(skill_ids) between 1 and 30),
  deliverables text not null check (char_length(deliverables) between 1 and 2000),
  acceptance_criteria text not null check (char_length(acceptance_criteria) between 1 and 2000),
  deadline date not null,
  city text not null check (char_length(city) between 1 and 100),
  remote boolean not null default true,
  languages text[] not null check (cardinality(languages) between 1 and 10),
  collaboration_mode public.collaboration_mode not null,
  reciprocal_deliverable text check (reciprocal_deliverable is null or char_length(reciprocal_deliverable) between 1 and 1000),
  budget_min numeric(12,2) check (budget_min is null or budget_min >= 0),
  budget_max numeric(12,2) check (budget_max is null or budget_max >= 0),
  currency char(3) check (currency is null or currency = 'INR'),
  payment_channel text check (payment_channel is null or char_length(payment_channel) between 1 and 120),
  usage_rights text not null check (char_length(usage_rights) between 1 and 1000),
  attribution text not null check (char_length(attribution) between 1 and 500),
  revision_limit integer not null default 1 check (revision_limit between 0 and 20),
  cancellation_terms text not null check (char_length(cancellation_terms) between 1 and 1000),
  visibility public.brief_visibility not null default 'invite_only',
  status public.brief_status not null default 'draft',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (collaboration_mode <> 'barter' or reciprocal_deliverable is not null),
  check (collaboration_mode <> 'paid' or (payment_channel is not null and (currency is null or currency = 'INR'))),
  check ((budget_min is null) = (budget_max is null)),
  check (budget_min is null or budget_max is null or budget_min <= budget_max)
);

create table public.idempotency_keys (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null references public.marketplace_users(id) on delete cascade,
  route text not null,
  key text not null,
  request_hash text not null,
  response_status integer not null check (response_status >= 0),
  response_json jsonb not null,
  created_at timestamptz not null default now(),
  unique (actor_id, route, key)
);

create table public.rate_limits (
  subject text not null,
  action text not null,
  window_start timestamptz not null,
  count integer not null default 1,
  primary key (subject, action, window_start)
);

create table public.audit_events (
  id bigint generated always as identity primary key,
  actor_id uuid references public.marketplace_users(id) on delete set null,
  action text not null,
  subject_type text not null,
  subject_id text not null,
  metadata jsonb not null default '{}'::jsonb,
  correlation_id text not null,
  created_at timestamptz not null default now()
);

alter table public.audit_events enable row level security;
revoke all on public.audit_events from anon, authenticated;
grant all on public.audit_events to service_role;

create or replace function public.marketplace_can_enter(p_actor uuid)
returns boolean
language plpgsql stable security definer set search_path = public
as $$
declare v_ok boolean;
begin
  select adult_attested_at is not null and invited_at is not null and suspended_at is null
    and deletion_requested_at is null and deletion_completed_at is null
    into v_ok from public.marketplace_users where id = p_actor;
  return coalesce(v_ok, false);
end;
$$;

create or replace function public.marketplace_is_verified(p_actor uuid)
returns boolean
language plpgsql stable security definer set search_path = public
as $$
declare v_ok boolean;
begin
  select verification_status = 'approved' and adult_attested_at is not null and invited_at is not null
    and suspended_at is null and deletion_requested_at is null and deletion_completed_at is null
    into v_ok from public.marketplace_users where id = p_actor;
  return coalesce(v_ok, false);
end;
$$;

create or replace function public.marketplace_current_user_can_enter()
returns boolean language sql stable security definer set search_path = public
as $$ select public.marketplace_can_enter(auth.uid()); $$;

create or replace function public.marketplace_current_user_verified()
returns boolean language sql stable security definer set search_path = public
as $$ select public.marketplace_is_verified(auth.uid()); $$;

create or replace function public.marketplace_public_profile_visible(p_profile uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select public.marketplace_current_user_verified()
    and exists (
      select 1 from public.talent_profiles p
      where p.id = p_profile and p.visibility = 'public' and public.marketplace_is_verified(p.user_id)
    );
$$;

create or replace function public.marketplace_brief_visible(p_brief uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select public.marketplace_current_user_verified()
    and exists (
      select 1 from public.briefs b
      where b.id = p_brief and b.status = 'published' and b.visibility = 'verified'
        and public.marketplace_is_verified(b.owner_id)
    );
$$;

create or replace function public.marketplace_require_verified(p_actor uuid)
returns void
language plpgsql stable security definer set search_path = public
as $$
begin
  if not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Invitation, adult verification, identity approval, and an active account are required';
  end if;
end;
$$;

create or replace function public.marketplace_idempotency_begin(
  p_actor uuid, p_route text, p_key text, p_request_hash text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare v_row public.idempotency_keys%rowtype;
begin
  insert into public.idempotency_keys (actor_id, route, key, request_hash, response_status, response_json)
  values (p_actor, p_route, p_key, p_request_hash, 0, 'null'::jsonb)
  on conflict (actor_id, route, key) do nothing;
  select * into v_row from public.idempotency_keys where actor_id = p_actor and route = p_route and key = p_key;
  if v_row.request_hash <> p_request_hash then
    raise exception using errcode = 'P0001', message = 'idempotency_conflict: This key was already used for a different request';
  end if;
  if v_row.response_status <> 0 then return v_row.response_json; end if;
  return null;
end;
$$;

create or replace function public.marketplace_idempotency_finish(
  p_actor uuid, p_route text, p_key text, p_result jsonb
) returns void
language plpgsql security definer set search_path = public
as $$
begin
  update public.idempotency_keys
  set response_status = (p_result->>'status')::integer, response_json = p_result
  where actor_id = p_actor and route = p_route and key = p_key and response_status = 0;
end;
$$;

create or replace function public.marketplace_rate_limit_check(
  p_subject text, p_action text, p_limit integer, p_window_seconds integer
) returns integer
language plpgsql security definer set search_path = public
as $$
declare v_now timestamptz := date_trunc('second', clock_timestamp());
declare v_start timestamptz;
declare v_count integer;
begin
  v_start := v_now - make_interval(secs => floor(extract(epoch from v_now)::numeric % p_window_seconds)::integer);
  insert into public.rate_limits (subject, action, window_start, count)
  values (p_subject, p_action, v_start, 1)
  on conflict (subject, action, window_start) do update set count = public.rate_limits.count + 1
  returning count into v_count;
  if v_count > p_limit then
    raise exception using errcode = 'P0001', message = 'rate_limited: Too many requests; try again later';
  end if;
  return v_count;
end;
$$;

revoke all on function public.marketplace_idempotency_begin(uuid,text,text,text) from public, anon, authenticated;
revoke all on function public.marketplace_idempotency_finish(uuid,text,text,jsonb) from public, anon, authenticated;
revoke all on function public.marketplace_rate_limit_check(text,text,integer,integer) from public, anon, authenticated;
grant execute on function public.marketplace_idempotency_begin(uuid,text,text,text) to service_role;
grant execute on function public.marketplace_idempotency_finish(uuid,text,text,jsonb) to service_role;
grant execute on function public.marketplace_rate_limit_check(text,text,integer,integer) to service_role;
revoke all on function public.marketplace_can_enter(uuid), public.marketplace_is_verified(uuid), public.marketplace_require_verified(uuid) from public, anon, authenticated;
revoke all on function public.marketplace_current_user_can_enter(), public.marketplace_current_user_verified(),
  public.marketplace_public_profile_visible(uuid), public.marketplace_brief_visible(uuid) from public, anon;
grant execute on function public.marketplace_can_enter(uuid), public.marketplace_is_verified(uuid) to service_role;
grant execute on function public.marketplace_require_verified(uuid) to service_role;
-- Policy evaluation requires these four helper grants. Direct authenticated RPC exposure is intentional:
-- they return only the caller's eligibility or a visibility boolean for otherwise RLS-discoverable data.
grant execute on function public.marketplace_current_user_can_enter(), public.marketplace_current_user_verified(),
  public.marketplace_public_profile_visible(uuid), public.marketplace_brief_visible(uuid) to authenticated, service_role;

create or replace function public.marketplace_account_attest_adult(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare v_attested_at timestamptz;
declare v_result jsonb;
begin
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  if p_payload->>'accepted' <> 'true' or p_payload->>'policyVersion' <> '2026-11-26' then
    raise exception using errcode = 'P0001', message = 'verification_required: Adult attestation must use the current policy';
  end if;
  select adult_attested_at into v_attested_at from public.marketplace_users
    where id = p_actor and suspended_at is null and deletion_requested_at is null and deletion_completed_at is null
    for update;
  if not found then raise exception using errcode = 'P0001', message = 'verification_required: An active account is required'; end if;
  v_attested_at := coalesce(v_attested_at, now());
  update public.marketplace_users set adult_attested_at = v_attested_at,
    adult_policy_version = '2026-11-26', updated_at = now() where id = p_actor;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'account.attest_adult', 'marketplace_user', p_actor::text,
    jsonb_build_object('policyVersion', '2026-11-26'), p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'adultAttestedAt', v_attested_at));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;
revoke all on function public.marketplace_account_attest_adult(uuid,text,text,text,jsonb,text) from public, anon, authenticated;
grant execute on function public.marketplace_account_attest_adult(uuid,text,text,text,jsonb,text) to service_role;

create or replace function public.handle_new_marketplace_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.marketplace_users (id, email)
  values (new.id, coalesce(new.email, ''));
  return new;
end;
$$;
revoke all on function public.handle_new_marketplace_user() from public, anon, authenticated;

create trigger on_auth_user_created
after insert on auth.users
for each row execute procedure public.handle_new_marketplace_user();

alter table public.marketplace_users enable row level security;
alter table public.roles enable row level security;
alter table public.skills enable row level security;
alter table public.talent_profiles enable row level security;
alter table public.profile_roles enable row level security;
alter table public.profile_skills enable row level security;
alter table public.briefs enable row level security;
alter table public.idempotency_keys enable row level security;
alter table public.rate_limits enable row level security;

revoke all on public.marketplace_users, public.roles, public.skills, public.talent_profiles,
  public.profile_roles, public.profile_skills, public.briefs, public.idempotency_keys, public.rate_limits
  from anon, authenticated;
grant select on public.marketplace_users, public.roles, public.skills, public.talent_profiles,
  public.profile_roles, public.profile_skills, public.briefs to authenticated;
grant all on public.marketplace_users, public.roles, public.skills, public.talent_profiles,
  public.profile_roles, public.profile_skills, public.briefs, public.idempotency_keys, public.rate_limits to service_role;

create policy "users read own membership" on public.marketplace_users
for select to authenticated using (id = auth.uid());

create policy "curated adults read taxonomy" on public.roles
for select to authenticated using (public.marketplace_current_user_can_enter());

create policy "curated adults read skills" on public.skills
for select to authenticated using (public.marketplace_current_user_can_enter());

create policy "users read own profile" on public.talent_profiles
for select to authenticated using (user_id = auth.uid());

create policy "verified adults read public profiles" on public.talent_profiles
for select to authenticated using (public.marketplace_public_profile_visible(id));

create policy "users read own profile roles" on public.profile_roles
for select to authenticated using (
  exists (select 1 from public.talent_profiles p where p.id = profile_id and p.user_id = auth.uid())
);

create policy "verified adults read public profile roles" on public.profile_roles
for select to authenticated using (public.marketplace_public_profile_visible(profile_id));

create policy "users read own profile skills" on public.profile_skills
for select to authenticated using (
  exists (select 1 from public.talent_profiles p where p.id = profile_id and p.user_id = auth.uid())
);

create policy "verified adults read public profile skills" on public.profile_skills
for select to authenticated using (public.marketplace_public_profile_visible(profile_id));

create policy "users read own briefs" on public.briefs
for select to authenticated using (owner_id = auth.uid());

create policy "verified adults read cohort briefs" on public.briefs
for select to authenticated using (public.marketplace_brief_visible(id));

create index briefs_discovery_idx on public.briefs (status, visibility, collaboration_mode, city, deadline);
create index briefs_owner_idx on public.briefs (owner_id, created_at desc);
create index profiles_discovery_idx on public.talent_profiles (visibility, availability_status, city, updated_at desc);
create index skills_role_idx on public.skills (role_id);
