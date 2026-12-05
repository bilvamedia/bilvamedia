-- Task 8: extend the existing briefs table with invite-aware discovery.
-- Invitations and blocks are service-controlled; portfolio reads are deliberately narrow.

-- ECMAScript String.trim() whitespace: WhiteSpace plus LineTerminator code points.
-- The explicit two-argument btrim set avoids locale/POSIX-space differences.
create or replace function public.marketplace_trim_text(p_value text)
returns text
language sql immutable strict parallel safe security invoker set search_path = ''
as $$
  select btrim(p_value, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF');
$$;
revoke all on function public.marketplace_trim_text(text) from public, anon, authenticated;
grant execute on function public.marketplace_trim_text(text) to service_role;

-- CHECK constraints cannot contain subqueries; this immutable helper applies the
-- same per-element nonblank/length contract to directly inserted text arrays.
create or replace function public.marketplace_brief_text_array_valid(p_values text[], p_max integer)
returns boolean
language sql immutable strict parallel safe security invoker set search_path = ''
as $$
  select coalesce(bool_and(value is not null and char_length(public.marketplace_trim_text(value)) between 1 and p_max), false)
  from unnest(p_values) as items(value);
$$;
revoke all on function public.marketplace_brief_text_array_valid(text[],integer) from public, anon, authenticated;
grant execute on function public.marketplace_brief_text_array_valid(text[],integer) to service_role;

alter table public.briefs
  add constraint briefs_nonblank_content check (
    char_length(public.marketplace_trim_text(title)) between 1 and 140
    and char_length(public.marketplace_trim_text(description)) between 1 and 3000
    and char_length(public.marketplace_trim_text(deliverables)) between 1 and 2000
    and char_length(public.marketplace_trim_text(acceptance_criteria)) between 1 and 2000
    and char_length(public.marketplace_trim_text(city)) between 1 and 100
    and char_length(public.marketplace_trim_text(usage_rights)) between 1 and 1000
    and char_length(public.marketplace_trim_text(attribution)) between 1 and 500
    and char_length(public.marketplace_trim_text(cancellation_terms)) between 1 and 1000
    and (reciprocal_deliverable is null or char_length(public.marketplace_trim_text(reciprocal_deliverable)) between 1 and 1000)
    and (payment_channel is null or char_length(public.marketplace_trim_text(payment_channel)) between 1 and 120)
    and public.marketplace_brief_text_array_valid(role_ids, 80)
    and public.marketplace_brief_text_array_valid(skill_ids, 80)
    and public.marketplace_brief_text_array_valid(languages, 60)
  ),
  add constraint briefs_commercial_terms check (
    (collaboration_mode = 'paid' and reciprocal_deliverable is null and payment_channel is not null
      and ((budget_min is null and budget_max is null and currency is null)
        or (budget_min is not null and budget_max is not null
          and currency is not null and currency = 'INR')))
    or
    (collaboration_mode = 'barter' and reciprocal_deliverable is not null
      and budget_min is null and budget_max is null and currency is null and payment_channel is null)
    or
    (collaboration_mode = 'skill_exchange' and reciprocal_deliverable is null
      and budget_min is null and budget_max is null and currency is null and payment_channel is null)
  );

create table public.brief_invites (
  brief_id uuid not null references public.briefs(id) on delete cascade,
  user_id uuid not null references public.marketplace_users(id) on delete cascade,
  invited_by uuid not null references public.marketplace_users(id) on delete restrict,
  created_at timestamptz not null default now(),
  primary key (brief_id, user_id)
);
alter table public.brief_invites enable row level security;
revoke all on public.brief_invites from public, anon, authenticated;
grant all on public.brief_invites to service_role;
create index brief_invites_user_idx on public.brief_invites (user_id, brief_id);

create table public.blocks (
  blocker_id uuid not null references public.marketplace_users(id) on delete cascade,
  blocked_id uuid not null references public.marketplace_users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
alter table public.blocks enable row level security;
revoke all on public.blocks from public, anon, authenticated;
grant select on public.blocks to authenticated;
grant all on public.blocks to service_role;
create policy "active users read own blocks" on public.blocks
  for select to authenticated
  using (blocker_id = (select auth.uid()) and (select public.marketplace_current_user_can_enter()));
create index blocks_blocked_idx on public.blocks (blocked_id, blocker_id);

-- Discovery and public portfolio reads must apply the same bidirectional blocks.
create or replace function public.marketplace_public_profile_visible(p_profile uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.marketplace_current_user_verified()
    and exists (
      select 1 from public.talent_profiles p
      where p.id = p_profile
        and p.visibility = 'public'
        and public.marketplace_is_verified(p.user_id)
        and not exists (
          select 1 from public.blocks b
          where (b.blocker_id = (select auth.uid()) and b.blocked_id = p.user_id)
            or (b.blocker_id = p.user_id and b.blocked_id = (select auth.uid()))
        )
    );
$$;
revoke all on function public.marketplace_public_profile_visible(uuid) from public, anon;
grant execute on function public.marketplace_public_profile_visible(uuid) to authenticated, service_role;

-- Keep the separate owner policy. This helper is callable by authenticated only
-- because PostgreSQL policy evaluation needs EXECUTE; it returns one boolean and
-- never returns invitation rows or counterparty identifiers.
create or replace function public.marketplace_brief_visible(p_brief uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.marketplace_current_user_verified()
    and exists (
      select 1 from public.briefs b
      where b.id = p_brief
        and b.status = 'published'
        and public.marketplace_is_verified(b.owner_id)
        and (
          b.visibility = 'verified'
          or exists (
            select 1 from public.brief_invites i
            where i.brief_id = b.id and i.user_id = (select auth.uid())
          )
        )
    );
$$;
revoke all on function public.marketplace_brief_visible(uuid) from public, anon;
grant execute on function public.marketplace_brief_visible(uuid) to authenticated, service_role;
drop policy "verified adults read cohort briefs" on public.briefs;
create policy "verified adults read visible briefs" on public.briefs
  for select to authenticated
  using ((select public.marketplace_brief_visible(id)));

-- Task 6 owners could not read portfolio rows. Task 8 permits exactly two read
-- paths: their own rows, or approved rows on an eligible public profile.
revoke all on public.portfolio_items from public, anon, authenticated;
grant select on public.portfolio_items to authenticated;
grant all on public.portfolio_items to service_role;
create policy "owners read own portfolio items" on public.portfolio_items
  for select to authenticated
  using (
    exists (
      select 1 from public.talent_profiles p
      where p.id = profile_id and p.user_id = (select auth.uid())
    )
  );
create policy "verified adults read approved public portfolio" on public.portfolio_items
  for select to authenticated
  using (
    moderation_status = 'approved'
    and (select public.marketplace_public_profile_visible(profile_id))
  );

create or replace function public.marketplace_brief_create(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_member public.marketplace_users%rowtype;
  v_brief public.briefs%rowtype;
  v_result jsonb;
  v_keys text[];
  v_roles text[];
  v_skills text[];
  v_languages text[];
  v_mode text;
  v_visibility text;
  v_deadline date;
  v_budget_min numeric;
  v_budget_max numeric;
  v_expected_keys constant text[] := array[
    'acceptanceCriteria','attribution','budgetMax','budgetMin','cancellationTerms','city',
    'collaborationMode','currency','deadline','deliverables','description','languages',
    'paymentChannel','reciprocalDeliverable','remote','revisionLimit','roleIds','skillIds',
    'title','usageRights','visibility'
  ];
begin
  -- Serialize current eligibility changes before validation and replay.
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Brief payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys
    from jsonb_object_keys(p_payload) as payload_keys(object_key);
  if v_keys is distinct from v_expected_keys then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Brief fields are invalid';
  end if;

  if exists (
    select 1 from jsonb_each(p_payload) entry
    where entry.key in ('title','description','deliverables','acceptanceCriteria','city','usageRights','attribution','cancellationTerms')
      and (
        jsonb_typeof(entry.value) <> 'string'
        or char_length(public.marketplace_trim_text(entry.value #>> '{}')) not between 1
          and case entry.key
            when 'title' then 140 when 'description' then 3000
            when 'deliverables' then 2000 when 'acceptanceCriteria' then 2000
            when 'city' then 100 when 'usageRights' then 1000
            when 'attribution' then 500 else 1000 end
      )
  ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Brief text fields are invalid';
  end if;

  if jsonb_typeof(p_payload->'roleIds') <> 'array'
    or jsonb_array_length(p_payload->'roleIds') not between 1 and 8
    or exists (
      select 1 from jsonb_array_elements(p_payload->'roleIds') item
      where jsonb_typeof(item) <> 'string' or char_length(public.marketplace_trim_text(item #>> '{}')) not between 1 and 80
    ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Select 1 to 8 valid roles';
  end if;
  select array_agg(public.marketplace_trim_text(value)) into v_roles from jsonb_array_elements_text(p_payload->'roleIds') value;
  if cardinality(v_roles) <> cardinality(array(select distinct unnest(v_roles))) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Role IDs must be unique';
  end if;

  if jsonb_typeof(p_payload->'skillIds') <> 'array'
    or jsonb_array_length(p_payload->'skillIds') not between 1 and 30
    or exists (
      select 1 from jsonb_array_elements(p_payload->'skillIds') item
      where jsonb_typeof(item) <> 'string' or char_length(public.marketplace_trim_text(item #>> '{}')) not between 1 and 80
    ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Select 1 to 30 valid skills';
  end if;
  select array_agg(public.marketplace_trim_text(value)) into v_skills from jsonb_array_elements_text(p_payload->'skillIds') value;
  if cardinality(v_skills) <> cardinality(array(select distinct unnest(v_skills))) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Skill IDs must be unique';
  end if;

  if jsonb_typeof(p_payload->'languages') <> 'array'
    or jsonb_array_length(p_payload->'languages') not between 1 and 10
    or exists (
      select 1 from jsonb_array_elements(p_payload->'languages') item
      where jsonb_typeof(item) <> 'string' or char_length(public.marketplace_trim_text(item #>> '{}')) not between 1 and 60
    ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Languages must contain 1 to 10 nonblank names';
  end if;
  select array_agg(public.marketplace_trim_text(value)) into v_languages from jsonb_array_elements_text(p_payload->'languages') value;
  if cardinality(v_languages) <> cardinality(array(select distinct unnest(v_languages))) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Languages must be unique';
  end if;

  if jsonb_typeof(p_payload->'collaborationMode') <> 'string'
    or (p_payload->>'collaborationMode') not in ('skill_exchange','barter','paid')
    or jsonb_typeof(p_payload->'visibility') <> 'string'
    or (p_payload->>'visibility') not in ('invite_only','verified')
    or jsonb_typeof(p_payload->'remote') <> 'boolean'
    or jsonb_typeof(p_payload->'revisionLimit') <> 'number'
    or (p_payload->'revisionLimit')::numeric <> trunc((p_payload->'revisionLimit')::numeric)
    or (p_payload->'revisionLimit')::numeric not between 0 and 20 then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Brief mode, visibility, or scalar fields are invalid';
  end if;
  v_mode := p_payload->>'collaborationMode';
  v_visibility := p_payload->>'visibility';

  if jsonb_typeof(p_payload->'deadline') <> 'string'
    or (p_payload->>'deadline') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Deadline must be a real ISO date';
  end if;
  begin
    v_deadline := (p_payload->>'deadline')::date;
  exception when others then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Deadline must be a real ISO date';
  end;
  if v_deadline < current_date then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Deadline cannot be in the past';
  end if;

  if p_payload->'reciprocalDeliverable' <> 'null'::jsonb and (
    jsonb_typeof(p_payload->'reciprocalDeliverable') <> 'string'
    or char_length(public.marketplace_trim_text(p_payload->>'reciprocalDeliverable')) not between 1 and 1000
  ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Reciprocal deliverable must be nonblank or null';
  end if;
  if p_payload->'paymentChannel' <> 'null'::jsonb and (
    jsonb_typeof(p_payload->'paymentChannel') <> 'string'
    or char_length(public.marketplace_trim_text(p_payload->>'paymentChannel')) not between 1 and 120
  ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Payment channel must be nonblank or null';
  end if;
  if p_payload->'currency' <> 'null'::jsonb and (
    jsonb_typeof(p_payload->'currency') <> 'string' or p_payload->>'currency' <> 'INR'
  ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Currency must be null or INR';
  end if;

  if p_payload->'budgetMin' <> 'null'::jsonb and (
    jsonb_typeof(p_payload->'budgetMin') <> 'number'
    or (p_payload->'budgetMin')::numeric < 0
    or (p_payload->'budgetMin')::numeric > 9999999999.99
    or (p_payload->'budgetMin')::numeric <> round((p_payload->'budgetMin')::numeric, 2)
  ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Minimum budget is invalid';
  end if;
  if p_payload->'budgetMax' <> 'null'::jsonb and (
    jsonb_typeof(p_payload->'budgetMax') <> 'number'
    or (p_payload->'budgetMax')::numeric < 0
    or (p_payload->'budgetMax')::numeric > 9999999999.99
    or (p_payload->'budgetMax')::numeric <> round((p_payload->'budgetMax')::numeric, 2)
  ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Maximum budget is invalid';
  end if;
  if p_payload->'budgetMin' <> 'null'::jsonb then
    v_budget_min := (p_payload->'budgetMin')::numeric;
  end if;
  if p_payload->'budgetMax' <> 'null'::jsonb then
    v_budget_max := (p_payload->'budgetMax')::numeric;
  end if;
  if (v_budget_min is null) <> (v_budget_max is null)
    or (v_budget_min is null and p_payload->'currency' <> 'null'::jsonb)
    or (v_budget_min is not null and (v_budget_min > v_budget_max or p_payload->>'currency' is distinct from 'INR')) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Budgets must be paired, ordered, and in INR';
  end if;

  if v_mode = 'paid' then
    if p_payload->'reciprocalDeliverable' <> 'null'::jsonb
      or nullif(public.marketplace_trim_text(p_payload->>'paymentChannel'), '') is null then
      raise exception using errcode = 'P0001', message = 'invalid_submission: Paid work requires an external payment channel and no reciprocal deliverable';
    end if;
  elsif v_mode = 'barter' then
    if nullif(public.marketplace_trim_text(p_payload->>'reciprocalDeliverable'), '') is null
      or p_payload->'budgetMin' <> 'null'::jsonb or p_payload->'budgetMax' <> 'null'::jsonb
      or p_payload->'currency' <> 'null'::jsonb or p_payload->'paymentChannel' <> 'null'::jsonb then
      raise exception using errcode = 'P0001', message = 'invalid_submission: Barter requires a reciprocal deliverable and forbids commercial terms';
    end if;
  else
    if p_payload->'reciprocalDeliverable' <> 'null'::jsonb
      or p_payload->'budgetMin' <> 'null'::jsonb or p_payload->'budgetMax' <> 'null'::jsonb
      or p_payload->'currency' <> 'null'::jsonb or p_payload->'paymentChannel' <> 'null'::jsonb then
      raise exception using errcode = 'P0001', message = 'invalid_submission: Skill exchange forbids production and commercial terms';
    end if;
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

  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    select * into v_brief from public.briefs
      where id = (v_result->'body'->'brief'->>'id')::uuid and owner_id = p_actor;
    if not found then
      raise exception using errcode = 'P0001', message = 'brief_not_found: The created brief is no longer available';
    end if;
    if v_brief.status <> 'published' then
      raise exception using errcode = 'P0001', message = 'invalid_transition: The created brief is no longer published';
    end if;
    if v_brief.visibility::text <> v_visibility then
      raise exception using errcode = 'P0001', message = 'invalid_transition: The created brief no longer has the requested visibility';
    end if;
    return v_result;
  end if;

  insert into public.briefs (
    owner_id, title, description, role_ids, skill_ids, deliverables, acceptance_criteria,
    deadline, city, remote, languages, collaboration_mode, reciprocal_deliverable,
    budget_min, budget_max, currency, payment_channel, usage_rights, attribution,
    revision_limit, cancellation_terms, visibility, status
  ) values (
    p_actor, public.marketplace_trim_text(p_payload->>'title'), public.marketplace_trim_text(p_payload->>'description'), v_roles, v_skills,
    public.marketplace_trim_text(p_payload->>'deliverables'), public.marketplace_trim_text(p_payload->>'acceptanceCriteria'), v_deadline,
    public.marketplace_trim_text(p_payload->>'city'), (p_payload->>'remote')::boolean, v_languages,
    v_mode::public.collaboration_mode, nullif(public.marketplace_trim_text(p_payload->>'reciprocalDeliverable'), ''),
    v_budget_min, v_budget_max, nullif(public.marketplace_trim_text(p_payload->>'currency'), ''),
    nullif(public.marketplace_trim_text(p_payload->>'paymentChannel'), ''), public.marketplace_trim_text(p_payload->>'usageRights'),
    public.marketplace_trim_text(p_payload->>'attribution'), (p_payload->>'revisionLimit')::integer,
    public.marketplace_trim_text(p_payload->>'cancellationTerms'), v_visibility::public.brief_visibility, 'published'
  ) returning * into v_brief;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'brief.publish', 'brief', v_brief.id::text, p_correlation_id);
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'brief', to_jsonb(v_brief)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Brief fields are invalid';
end;
$$;
revoke all on function public.marketplace_brief_create(uuid,text,text,text,jsonb,text) from public, anon, authenticated;
grant execute on function public.marketplace_brief_create(uuid,text,text,text,jsonb,text) to service_role;

create or replace function public.marketplace_brief_invite(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_member public.marketplace_users%rowtype;
  v_brief public.briefs%rowtype;
  v_invitee uuid;
  v_result jsonb;
  v_keys text[];
begin
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Invitation payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys
    from jsonb_object_keys(p_payload) as payload_keys(object_key);
  if v_keys is distinct from array['briefId','userId']
    or jsonb_typeof(p_payload->'briefId') <> 'string'
    or jsonb_typeof(p_payload->'userId') <> 'string'
    or (p_payload->>'briefId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or (p_payload->>'userId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: briefId and userId must be valid UUIDs';
  end if;
  v_invitee := (p_payload->>'userId')::uuid;

  select * into v_brief from public.briefs where id = (p_payload->>'briefId')::uuid for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'brief_not_found: The brief was not found';
  end if;
  if v_brief.owner_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: Only the brief owner can invite';
  end if;
  if v_brief.visibility <> 'invite_only' or v_brief.status <> 'published' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Invitations require a published invite-only brief';
  end if;
  if v_invitee = p_actor or not public.marketplace_is_verified(v_invitee) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Invitees must be other currently verified adults';
  end if;

  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    if not exists (
      select 1 from public.brief_invites
        where brief_id = v_brief.id and user_id = v_invitee
    ) then
      raise exception using errcode = 'P0001', message = 'invalid_transition: The invitation is no longer active';
    end if;
    return v_result;
  end if;
  insert into public.brief_invites (brief_id, user_id, invited_by)
    values (v_brief.id, v_invitee, p_actor)
    on conflict (brief_id, user_id) do update set invited_by = excluded.invited_by;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'brief.invite', 'brief', v_brief.id::text, p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Invitation fields are invalid';
end;
$$;
revoke all on function public.marketplace_brief_invite(uuid,text,text,text,jsonb,text) from public, anon, authenticated;
grant execute on function public.marketplace_brief_invite(uuid,text,text,text,jsonb,text) to service_role;

create or replace function public.marketplace_provider_ineligibility(p_brief_id uuid, p_provider uuid)
returns text
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_brief public.briefs%rowtype;
  v_profile public.talent_profiles%rowtype;
begin
  select * into v_brief from public.briefs where id = p_brief_id;
  if not found or v_brief.status <> 'published' or not public.marketplace_is_verified(v_brief.owner_id) then
    return 'brief_unavailable';
  end if;
  if not public.marketplace_is_verified(p_provider) then return 'verification_required'; end if;
  select * into v_profile from public.talent_profiles where user_id = p_provider;
  if not found or v_profile.visibility <> 'public'
    or v_profile.availability_status not in ('available','limited') then
    return 'profile_unavailable';
  end if;
  if v_brief.visibility = 'invite_only' and not exists (
    select 1 from public.brief_invites i where i.brief_id = v_brief.id and i.user_id = p_provider
  ) then return 'invitation_required'; end if;
  if not exists (
    select 1 from public.profile_roles r where r.profile_id = v_profile.id and r.role_id = any(v_brief.role_ids)
  ) then return 'role_mismatch'; end if;
  if not exists (
    select 1 from public.profile_skills s where s.profile_id = v_profile.id and s.skill_id = any(v_brief.skill_ids)
  ) then return 'skill_mismatch'; end if;
  if not (v_brief.collaboration_mode = any(v_profile.collaboration_modes)) then return 'mode_mismatch'; end if;
  if not v_brief.remote and v_brief.city <> v_profile.city then return 'city_mismatch'; end if;
  if exists (
    select 1 from unnest(v_brief.languages) required_language
    where not (required_language = any(v_profile.languages))
  ) then return 'language_mismatch'; end if;
  return null;
end;
$$;
revoke all on function public.marketplace_provider_ineligibility(uuid,uuid) from public, anon, authenticated;
grant execute on function public.marketplace_provider_ineligibility(uuid,uuid) to service_role;

create or replace function public.marketplace_brief_providers(p_actor uuid, p_brief_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_brief public.briefs%rowtype;
  v_result jsonb;
begin
  if not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_brief from public.briefs
    where id = p_brief_id and owner_id = p_actor and status = 'published';
  if not found then
    raise exception using errcode = 'P0001', message = 'brief_not_found: Your published brief was not found';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'profile', to_jsonb(matches) - 'roles' - 'skills',
    'roles', matches.roles,
    'skills', matches.skills
  )), '[]'::jsonb) into v_result
  from (
    select p.*,
      (select coalesce(array_agg(role_id order by role_id), '{}') from public.profile_roles where profile_id = p.id) as roles,
      (select coalesce(array_agg(skill_id order by skill_id), '{}') from public.profile_skills where profile_id = p.id) as skills
    from public.talent_profiles p
    where p.user_id <> p_actor
      and public.marketplace_provider_ineligibility(p_brief_id, p.user_id) is null
      and not exists (
        select 1 from public.blocks b
        where (b.blocker_id = p_actor and b.blocked_id = p.user_id)
          or (b.blocker_id = p.user_id and b.blocked_id = p_actor)
      )
    order by p.updated_at desc, p.id
    limit 50
  ) matches;
  return v_result;
end;
$$;
revoke all on function public.marketplace_brief_providers(uuid,uuid) from public, anon, authenticated;
grant execute on function public.marketplace_brief_providers(uuid,uuid) to service_role;

create index briefs_discovery_order_idx on public.briefs (status, created_at desc, id);
create index profiles_discovery_order_idx on public.talent_profiles (visibility, availability_status, updated_at desc, id);
create index portfolio_profile_order_idx on public.portfolio_items (profile_id, sort_order, created_at, id);
