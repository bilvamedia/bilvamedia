create type public.verification_case_status as enum ('pending', 'approved', 'rejected');
create type public.portfolio_kind as enum ('image', 'video', 'link');
create type public.moderation_status as enum ('pending', 'approved', 'rejected', 'hidden');

create table public.verification_cases (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references public.marketplace_users(id) on delete cascade,
  status public.verification_case_status not null default 'pending',
  storage_path text check (storage_path is null or char_length(storage_path) between 1 and 1024),
  reviewed_by uuid references public.marketplace_users(id) on delete set null,
  reviewed_at timestamptz,
  rejection_reason text check (rejection_reason is null or char_length(btrim(rejection_reason)) between 1 and 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (status = 'pending' and reviewed_by is null and reviewed_at is null and rejection_reason is null)
    or (status = 'approved' and reviewed_at is not null and rejection_reason is null)
    or (status = 'rejected' and reviewed_at is not null and rejection_reason is not null)
  )
);

create table public.portfolio_items (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.talent_profiles(id) on delete cascade,
  kind public.portfolio_kind not null,
  storage_path text check (storage_path is null or char_length(storage_path) between 1 and 1024),
  external_url text check (external_url is null or char_length(external_url) between 1 and 2048),
  title text not null check (char_length(btrim(title)) between 1 and 140),
  description text not null default '' check (char_length(description) <= 2000),
  rights_declared_at timestamptz not null,
  moderation_status public.moderation_status not null default 'pending',
  sort_order integer not null default 0 check (sort_order >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (kind = 'link' and external_url is not null and storage_path is null)
    or (kind <> 'link' and storage_path is not null and external_url is null)
  )
);

alter table public.verification_cases enable row level security;
alter table public.portfolio_items enable row level security;

revoke all on public.verification_cases, public.portfolio_items from public, anon, authenticated;
revoke all on type public.verification_case_status, public.portfolio_kind, public.moderation_status from public, anon, authenticated;
grant select on public.verification_cases to authenticated;
grant all on public.verification_cases, public.portfolio_items to service_role;
grant usage on type public.verification_case_status to authenticated, service_role;
grant usage on type public.portfolio_kind, public.moderation_status to service_role;

create policy "curated users read own verification" on public.verification_cases
for select to authenticated using (
  user_id = (select auth.uid()) and (select public.marketplace_current_user_can_enter())
);

create index portfolio_profile_idx on public.portfolio_items (profile_id, sort_order, created_at);
create index verification_queue_idx on public.verification_cases (status, created_at);

create or replace function public.marketplace_profile_upsert(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_member public.marketplace_users%rowtype;
  v_profile public.talent_profiles%rowtype;
  v_result jsonb;
  v_keys text[];
  v_roles text[];
  v_skills text[];
  v_languages text[];
  v_modes text[];
  v_expected_keys constant text[] := array[
    'availability','availabilityStatus','bio','city','collaborationModes','headline','languages','roleIds','skillIds','slug'
  ];
begin
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or v_member.adult_attested_at is null or v_member.invited_at is null
    or v_member.suspended_at is not null or v_member.deletion_requested_at is not null
    or v_member.deletion_completed_at is not null then
    raise exception using errcode = 'P0001', message = 'invitation_required: An invited adult with an active account is required';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Profile payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys
  from jsonb_object_keys(p_payload) as payload_keys(object_key);
  if v_keys is distinct from v_expected_keys then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Profile fields are invalid';
  end if;
  if jsonb_typeof(p_payload->'slug') <> 'string'
    or char_length(p_payload->>'slug') not between 1 and 80
    or (p_payload->>'slug') !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'
    or jsonb_typeof(p_payload->'headline') <> 'string'
    or char_length(btrim(p_payload->>'headline')) not between 1 and 120
    or jsonb_typeof(p_payload->'bio') <> 'string'
    or char_length(btrim(p_payload->>'bio')) not between 1 and 2000
    or jsonb_typeof(p_payload->'city') <> 'string'
    or char_length(btrim(p_payload->>'city')) not between 1 and 100
    or jsonb_typeof(p_payload->'availability') <> 'string'
    or char_length(btrim(p_payload->>'availability')) not between 1 and 500
    or jsonb_typeof(p_payload->'availabilityStatus') <> 'string'
    or (p_payload->>'availabilityStatus') not in ('available','limited','unavailable') then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Profile text fields are invalid';
  end if;

  if jsonb_typeof(p_payload->'languages') <> 'array' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Languages must be an array';
  end if;
  if jsonb_array_length(p_payload->'languages') not between 1 and 10
    or exists (
      select 1 from jsonb_array_elements(p_payload->'languages') item
      where jsonb_typeof(item) <> 'string' or char_length(btrim(item #>> '{}')) not between 1 and 60
    ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Languages must contain 1 to 10 nonblank names';
  end if;
  select array_agg(value) into v_languages from jsonb_array_elements_text(p_payload->'languages') value;
  if cardinality(v_languages) <> cardinality(array(select distinct unnest(v_languages))) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Languages must be unique';
  end if;

  if jsonb_typeof(p_payload->'collaborationModes') <> 'array' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Collaboration modes must be an array';
  end if;
  if jsonb_array_length(p_payload->'collaborationModes') not between 1 and 3
    or exists (
      select 1 from jsonb_array_elements(p_payload->'collaborationModes') item
      where jsonb_typeof(item) <> 'string' or (item #>> '{}') not in ('skill_exchange','barter','paid')
    ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Select 1 to 3 valid collaboration modes';
  end if;
  select array_agg(value) into v_modes from jsonb_array_elements_text(p_payload->'collaborationModes') value;
  if cardinality(v_modes) <> cardinality(array(select distinct unnest(v_modes))) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Collaboration modes must be unique';
  end if;

  if jsonb_typeof(p_payload->'roleIds') <> 'array' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Roles must be an array';
  end if;
  if jsonb_array_length(p_payload->'roleIds') not between 1 and 8
    or exists (
      select 1 from jsonb_array_elements(p_payload->'roleIds') item
      where jsonb_typeof(item) <> 'string' or char_length(btrim(item #>> '{}')) not between 1 and 80
    ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Select 1 to 8 valid roles';
  end if;
  select array_agg(value) into v_roles from jsonb_array_elements_text(p_payload->'roleIds') value;
  if cardinality(v_roles) <> cardinality(array(select distinct unnest(v_roles))) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Role IDs must be unique';
  end if;

  if jsonb_typeof(p_payload->'skillIds') <> 'array' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Skills must be an array';
  end if;
  if jsonb_array_length(p_payload->'skillIds') not between 1 and 30
    or exists (
      select 1 from jsonb_array_elements(p_payload->'skillIds') item
      where jsonb_typeof(item) <> 'string' or char_length(btrim(item #>> '{}')) not between 1 and 80
    ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Select 1 to 30 valid skills';
  end if;
  select array_agg(value) into v_skills from jsonb_array_elements_text(p_payload->'skillIds') value;
  if cardinality(v_skills) <> cardinality(array(select distinct unnest(v_skills))) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Skill IDs must be unique';
  end if;

  if exists (
    select 1 from unnest(v_roles) role_id
    where not exists (select 1 from public.roles where id = role_id and active)
  ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Select active roles';
  end if;
  if exists (
    select 1 from unnest(v_skills) skill_id
    where not exists (
      select 1 from public.skills where id = skill_id and active and role_id = any(v_roles)
    )
  ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Skills must belong to the selected roles';
  end if;
  if exists (
    select 1 from public.talent_profiles where slug = p_payload->>'slug' and user_id <> p_actor
  ) then
    raise exception using errcode = 'P0001', message = 'slug_taken: That profile URL is already in use';
  end if;

  select * into v_profile from public.talent_profiles where user_id = p_actor for update;
  if found and v_profile.visibility = 'suspended' then
    raise exception using errcode = 'P0001', message = 'forbidden: A suspended profile cannot be edited';
  end if;

  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;

  insert into public.talent_profiles (
    user_id, slug, headline, bio, city, languages, collaboration_modes,
    availability, availability_status, visibility, updated_at
  ) values (
    p_actor, p_payload->>'slug', btrim(p_payload->>'headline'), btrim(p_payload->>'bio'), btrim(p_payload->>'city'),
    v_languages, v_modes::public.collaboration_mode[], btrim(p_payload->>'availability'),
    (p_payload->>'availabilityStatus')::public.availability_status, 'private', now()
  )
  on conflict (user_id) do update set
    slug = excluded.slug, headline = excluded.headline, bio = excluded.bio, city = excluded.city,
    languages = excluded.languages, collaboration_modes = excluded.collaboration_modes,
    availability = excluded.availability, availability_status = excluded.availability_status,
    visibility = case when public.talent_profiles.visibility = 'suspended' then 'suspended'::public.profile_visibility else 'private'::public.profile_visibility end,
    updated_at = now()
  returning * into v_profile;

  delete from public.profile_roles where profile_id = v_profile.id;
  delete from public.profile_skills where profile_id = v_profile.id;
  insert into public.profile_roles (profile_id, role_id) select v_profile.id, role_id from unnest(v_roles) role_id;
  insert into public.profile_skills (profile_id, skill_id) select v_profile.id, skill_id from unnest(v_skills) skill_id;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'profile.upsert', 'talent_profile', v_profile.id::text,
    jsonb_build_object('visibility', v_profile.visibility), p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'profile',
    to_jsonb(v_profile) || jsonb_build_object(
      'roles', coalesce((select array_agg(role_id order by role_id) from public.profile_roles where profile_id = v_profile.id), '{}'),
      'skills', coalesce((select array_agg(skill_id order by skill_id) from public.profile_skills where profile_id = v_profile.id), '{}')
    )));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when unique_violation then
  if sqlerrm like '%talent_profiles_slug_key%' then
    raise exception using errcode = 'P0001', message = 'slug_taken: That profile URL is already in use';
  end if;
  raise;
when data_exception or check_violation or not_null_violation or foreign_key_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Profile fields are invalid';
end;
$$;

create or replace function public.marketplace_profile_publish(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_member public.marketplace_users%rowtype;
  v_profile public.talent_profiles%rowtype;
  v_profile_id uuid;
  v_result jsonb;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: profileId must be a valid UUID';
  end if;
  if (select count(*) from jsonb_object_keys(p_payload)) <> 1
    or jsonb_typeof(p_payload->'profileId') <> 'string'
    or (p_payload->>'profileId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: profileId must be a valid UUID';
  end if;
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or v_member.adult_attested_at is null or v_member.invited_at is null
    or v_member.suspended_at is not null or v_member.deletion_requested_at is not null
    or v_member.deletion_completed_at is not null then
    raise exception using errcode = 'P0001', message = 'invitation_required: An invited adult with an active account is required';
  end if;
  if v_member.verification_status <> 'approved' then
    raise exception using errcode = 'P0001', message = 'verification_required: Identity approval is required before publication';
  end if;
  v_profile_id := (p_payload->>'profileId')::uuid;

  select * into v_profile from public.talent_profiles where id = v_profile_id and user_id = p_actor for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'profile_not_found: Profile was not found';
  end if;
  if v_profile.visibility = 'suspended' then
    raise exception using errcode = 'P0001', message = 'forbidden: A suspended profile cannot be published';
  end if;
  -- A moderator takedown hides the profile by setting visibility = 'private' (0010_privacy.sql), so
  -- without this the owner's own publish call silently reverses the restriction, and the still-active
  -- takedown record then refuses to hide the profile a second time.
  if exists (
    select 1 from public.content_takedowns
    where subject_type = 'profile' and subject_id = v_profile.id and restored_at is null
  ) then
    raise exception using errcode = 'P0001', message = 'forbidden: A moderated profile cannot be published until the takedown is restored';
  end if;
  if not exists (
    select 1 from public.portfolio_items where profile_id = v_profile.id and moderation_status = 'approved'
  ) then
    raise exception using errcode = 'P0001', message = 'publication_required: Add at least one approved work sample before publishing';
  end if;

  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  update public.talent_profiles set visibility = 'public', updated_at = now() where id = v_profile.id returning * into v_profile;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
  values (p_actor, 'profile.publish', 'talent_profile', v_profile.id::text, '{}'::jsonb, p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'profile',
    to_jsonb(v_profile) || jsonb_build_object(
      'roles', coalesce((select array_agg(role_id order by role_id) from public.profile_roles where profile_id = v_profile.id), '{}'),
      'skills', coalesce((select array_agg(skill_id order by skill_id) from public.profile_skills where profile_id = v_profile.id), '{}')
    )));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception then
  raise exception using errcode = 'P0001', message = 'invalid_submission: profileId must be a valid UUID';
end;
$$;

create or replace function public.marketplace_verification_create(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_member public.marketplace_users%rowtype;
  v_profile_id uuid;
  v_case public.verification_cases%rowtype;
  v_result jsonb;
  v_inserted boolean;
  v_http_status integer;
begin
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or v_member.adult_attested_at is null or v_member.invited_at is null
    or v_member.suspended_at is not null or v_member.deletion_requested_at is not null
    or v_member.deletion_completed_at is not null then
    raise exception using errcode = 'P0001', message = 'invitation_required: An invited adult with an active account is required';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' or p_payload <> '{}'::jsonb then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Verification payload must be an empty object';
  end if;
  select id into v_profile_id from public.talent_profiles where user_id = p_actor for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'profile_required: Create your professional profile before verification';
  end if;
  select * into v_case from public.verification_cases where user_id = p_actor for update;
  if found and v_case.status = 'rejected' then
    raise exception using errcode = 'P0001', message = 'verification_locked: A moderator must reset a rejected case before resubmission';
  end if;

  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  if not found then
    insert into public.verification_cases (user_id, status) values (p_actor, 'pending')
    on conflict (user_id) do nothing returning * into v_case;
    v_inserted := found;
    if not v_inserted then
      select * into v_case from public.verification_cases where user_id = p_actor for update;
      if not found then
        raise exception using errcode = 'P0001', message = 'invalid_submission: Verification case could not be created';
      end if;
      if v_case.status = 'rejected' then
        raise exception using errcode = 'P0001', message = 'verification_locked: A moderator must reset a rejected case before resubmission';
      end if;
    end if;
  else
    v_inserted := false;
  end if;
  if v_inserted then
    update public.marketplace_users set verification_status = 'pending', updated_at = now() where id = p_actor;
    insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'verification.create', 'verification_case', v_case.id::text, '{}'::jsonb, p_correlation_id);
    v_http_status := 201;
  else
    v_http_status := 200;
  end if;
  v_result := jsonb_build_object('status', v_http_status, 'body', jsonb_build_object('ok', true, 'verification', to_jsonb(v_case)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

revoke all on function public.marketplace_profile_upsert(uuid,text,text,text,jsonb,text),
  public.marketplace_profile_publish(uuid,text,text,text,jsonb,text),
  public.marketplace_verification_create(uuid,text,text,text,jsonb,text)
from public, anon, authenticated;
grant execute on function public.marketplace_profile_upsert(uuid,text,text,text,jsonb,text),
  public.marketplace_profile_publish(uuid,text,text,text,jsonb,text),
  public.marketplace_verification_create(uuid,text,text,text,jsonb,text)
to service_role;
