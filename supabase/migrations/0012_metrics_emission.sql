-- Task 13 Step 6: first-party product metrics, emitted inside the owning SQL RPC.
--
-- Every write below sits next to the audit_events insert for the same mutation, which is the
-- position that already guarantees the three counting rules the pilot needs:
--   * it runs after the domain row is actually written, so the event describes committed state;
--   * it is inside the same transaction, so a later raise in the RPC removes the event with the
--     mutation it described and a failed mutation adds none;
--   * it sits below marketplace_idempotency_begin's replay return, so replaying the same key
--     returns the stored response before reaching this line and adds no second event, and
--     reusing that key with a different payload raises idempotency_conflict and rolls back.
--
-- The properties are exactly the contract in the Phase 1 plan: no message bodies, no private
-- file paths, no payment fields, no names. roleIds stays a JSON array because stringifying it
-- would turn a role list into one unqueryable value. These rows are NOT anonymous: actor_id is
-- populated for every event emitted here, which is what makes the pilot's per-actor funnels
-- computable. Only collaboration_completed, emitted in 0008_agreements.sql:864-866, omits the
-- actor, and that omission is that migration's own deliberate choice.
--
-- block_created is the one shipped event whose payload contradicts the plan's no-properties list:
-- 0009_trust.sql:471 carries a peer user id where the plan lists none. This migration does NOT
-- rewrite it, because silently dropping a field from a shipped event is data loss rather than a
-- privacy fix. The deviation is recorded below at the grants note and pinned by tests so the
-- stream and the contract cannot drift apart unnoticed.
--
-- collaboration_completed already exists in 0008 and needs no change. The two verification
-- decisions share one site because the decision value selects the event name.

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
  -- Task 13 first-party metric, same transaction as the publish. actor_id is the only column that
  -- ties this event back to the fixture: the contract deliberately carries no brief id, and the
  -- shared synthetic cleanup can only remove what it can attribute.
  insert into public.analytics_events (actor_id, name, properties)
    values (p_actor, 'brief_published', jsonb_build_object('collaborationMode', v_brief.collaboration_mode,
      'roleIds', to_jsonb(v_brief.role_ids)));
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true, 'brief', to_jsonb(v_brief)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Brief fields are invalid';
end;
$$;

create or replace function public.marketplace_request_create(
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
  insert into public.analytics_events (actor_id, name, properties)
    values (p_actor, 'request_sent', jsonb_build_object('requestId', v_request.id));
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

create or replace function public.marketplace_request_transition(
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
    -- Only accept and decline are responses; withdraw, cancel, dispute and the moderator actions
    -- move the same row but must not be counted as an answer to the request.
    if v_action in ('accept','decline') then
      insert into public.analytics_events (actor_id, name, properties)
        values (p_actor, 'request_responded', jsonb_build_object('requestId', v_request.id, 'decision', v_action));
    end if;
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

create or replace function public.marketplace_agreement_sign(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_agreement public.agreements%rowtype;
  v_cached public.agreements%rowtype;
  v_result jsonb;
  v_terms jsonb;
  v_mode text;
  v_other uuid;
  v_signed boolean;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_agreement_sign');
  perform public.marketplace_validate_agreement_payload(p_payload);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
  if v_request.sender_id <> p_actor and v_request.recipient_user_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: You are not a participant in this request';
  end if;
  v_other := case when p_actor = v_request.sender_id then v_request.recipient_user_id else v_request.sender_id end;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    -- A replay only succeeds while the drafted outcome is still the live one.
    select * into v_cached from public.agreements where id = (v_result->'body'->'agreement'->>'id')::uuid for update;
    if not found or v_request.version <> (v_result->'body'->>'requestVersion')::integer
      or v_cached.version <> (v_result->'body'->'agreement'->>'version')::integer
      or v_cached.status::text <> (v_result->'body'->'agreement'->>'status') then
      raise exception using errcode = 'P0001', message = 'version_conflict: The agreement changed after this action was applied';
    end if;
    return v_result;
  end if;
  select b.collaboration_mode into v_mode from public.briefs b where b.id = v_request.brief_id;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: The brief is no longer available'; end if;
  v_terms := public.marketplace_validate_agreement_terms(p_payload->'terms', v_mode);
  if v_request.version <> (p_payload->'expectedVersion')::integer then
    raise exception using errcode = 'P0001', message = 'version_conflict: The request changed before this action was applied';
  end if;
  if v_request.status <> 'agreement_pending' or v_request.cancellation_requested_by is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Signatures are only accepted on a pending agreement';
  end if;
  select * into v_agreement from public.agreements where request_id = v_request.id order by version desc limit 1 for update;
  if not found then
    insert into public.agreements (request_id, version, terms, status, sender_signed_at, recipient_signed_at)
      values (v_request.id, 1, v_terms, 'draft',
        case when p_actor = v_request.sender_id then now() end,
        case when p_actor = v_request.recipient_user_id then now() end)
      returning * into v_agreement;
    v_signed := false;
  elsif v_agreement.status = 'draft' then
    if v_agreement.terms <> v_terms then
      raise exception using errcode = 'P0001', message = 'version_conflict: The submitted terms differ from the drafted agreement';
    end if;
    if (p_actor = v_request.sender_id and v_agreement.sender_signed_at is not null)
      or (p_actor = v_request.recipient_user_id and v_agreement.recipient_signed_at is not null) then
      raise exception using errcode = 'P0001', message = 'invalid_transition: You already signed this agreement version';
    end if;
    v_signed := (p_actor = v_request.sender_id and v_agreement.recipient_signed_at is not null)
      or (p_actor = v_request.recipient_user_id and v_agreement.sender_signed_at is not null);
    update public.agreements set
      status = case when v_signed then 'signed'::public.agreement_status else 'draft'::public.agreement_status end,
      sender_signed_at = case when p_actor = v_request.sender_id then now() else sender_signed_at end,
      recipient_signed_at = case when p_actor = v_request.recipient_user_id then now() else recipient_signed_at end
      where id = v_agreement.id returning * into v_agreement;
  else
    raise exception using errcode = 'P0001', message = 'invalid_transition: This agreement version is already signed or superseded';
  end if;
  update public.requests set status = case when v_signed then 'active' else status end,
    version = version + 1, updated_at = now() where id = v_request.id returning * into v_request;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'agreement.sign', 'agreement', v_agreement.id::text,
      jsonb_build_object('agreementVersion', v_agreement.version, 'status', v_agreement.status), p_correlation_id);
  -- One event per party signature: the first sign records one, the sign that activates the
  -- collaboration records the second, and a new version after an amendment starts over at its own
  -- version number.
  insert into public.analytics_events (actor_id, name, properties)
    values (p_actor, 'agreement_signed', jsonb_build_object('requestId', v_request.id,
      'version', v_agreement.version));
  if v_signed then
    perform public.marketplace_collaboration_notify(v_other, 'agreement_signed', 'Agreement signed',
      'Both parties signed the agreement. The collaboration is active.', v_request.id,
      'agreement_signed:' || v_request.id::text || ':' || v_agreement.version::text);
  else
    perform public.marketplace_collaboration_notify(v_other, 'agreement_pending_signature', 'Signature requested',
      'Your collaborator signed the draft agreement. Review and sign it.', v_request.id,
      'agreement_pending_signature:' || v_request.id::text || ':' || v_agreement.version::text);
  end if;
  v_result := jsonb_build_object('status', 200, 'body',
    jsonb_build_object('ok', true, 'agreement', to_jsonb(v_agreement), 'requestVersion', v_request.version));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Agreement fields are invalid';
end;
$$;

create or replace function public.marketplace_submission_create(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_submission public.submissions%rowtype;
  v_cached public.submissions%rowtype;
  v_agreement public.agreements%rowtype;
  v_result jsonb;
  v_files jsonb;
  v_mode text;
  v_next integer;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_submission_create');
  perform public.marketplace_validate_submission_payload(p_payload, false);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
  if v_request.recipient_user_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: Only the provider can submit deliverables';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    select * into v_cached from public.submissions where id = (v_result->'body'->'submission'->>'id')::uuid for update;
    if not found or v_cached.created_by <> p_actor or v_cached.replaced_at is not null
      or v_request.version <> (v_result->'body'->>'requestVersion')::integer then
      raise exception using errcode = 'P0001', message = 'version_conflict: The submission changed after this action was applied';
    end if;
    return v_result;
  end if;
  if v_request.status = 'submitted' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Delivered work must be replaced, not created again';
  end if;
  if v_request.status <> 'active' then
    raise exception using errcode = 'P0001', message = 'active_agreement_required: A signed active agreement is required';
  end if;
  if v_request.cancellation_requested_by is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Resolve the pending cancellation before delivering work';
  end if;
  select b.collaboration_mode into v_mode from public.briefs b where b.id = v_request.brief_id;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: The brief is no longer available'; end if;
  select * into v_agreement from public.agreements where request_id = v_request.id order by version desc limit 1 for update;
  if not found or v_agreement.status <> 'signed' then
    raise exception using errcode = 'P0001', message = 'active_agreement_required: A signed active agreement is required';
  end if;
  v_files := p_payload->'files';
  if (v_mode = 'skill_exchange') <> (jsonb_array_length(v_files) = 0) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Deliverable files do not match the agreement mode';
  end if;
  select coalesce(max(s.version), 0) + 1 into v_next from public.submissions s where s.agreement_id = v_agreement.id;
  insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by)
    values (v_request.id, v_agreement.id, v_agreement.version, v_next,
      public.marketplace_trim_text(p_payload->>'notes'), p_actor)
    returning * into v_submission;
  v_files := public.marketplace_attach_submission_files(v_submission.id, v_request.id, p_actor, v_files);
  update public.requests set status = 'submitted', completion_confirmed_by = null,
    version = version + 1, updated_at = now() where id = v_request.id returning * into v_request;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'submission.create', 'submission', v_submission.id::text,
      jsonb_build_object('submissionVersion', v_submission.version, 'status', v_request.status), p_correlation_id);
  insert into public.analytics_events (actor_id, name, properties)
    values (p_actor, 'submission_created', jsonb_build_object('requestId', v_request.id,
      'version', v_submission.version));
  perform public.marketplace_collaboration_notify(v_request.sender_id, 'submission_received', 'Submission received',
    'Your collaborator submitted the delivery for review.', v_request.id,
    'submission_received:' || v_request.id::text || ':' || v_submission.id::text);
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true,
    'submission', to_jsonb(v_submission) || jsonb_build_object('files', v_files), 'requestVersion', v_request.version));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Submission fields are invalid';
end;
$$;

create or replace function public.marketplace_submission_replace(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_member public.marketplace_users%rowtype;
  v_request public.requests%rowtype;
  v_target public.submissions%rowtype;
  v_submission public.submissions%rowtype;
  v_cached public.submissions%rowtype;
  v_agreement public.agreements%rowtype;
  v_result jsonb;
  v_files jsonb;
  v_mode text;
  v_limit integer;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_submission_replace');
  perform public.marketplace_validate_submission_payload(p_payload, true);
  select * into v_member from public.marketplace_users where id = p_actor for update;
  if not found or not public.marketplace_is_verified(p_actor) then
    raise exception using errcode = 'P0001', message = 'verification_required: Current verified adult eligibility is required';
  end if;
  select * into v_request from public.requests where id = (p_payload->>'requestId')::uuid for update;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: Request not found'; end if;
  if v_request.recipient_user_id <> p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: Only the provider can replace submissions';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then
    select * into v_cached from public.submissions where id = (v_result->'body'->'submission'->>'id')::uuid for update;
    if not found or v_cached.created_by <> p_actor or v_cached.replaced_at is not null
      or v_request.version <> (v_result->'body'->>'requestVersion')::integer then
      raise exception using errcode = 'P0001', message = 'version_conflict: The submission changed after this action was applied';
    end if;
    return v_result;
  end if;
  if v_request.version <> (p_payload->'expectedVersion')::integer then
    raise exception using errcode = 'P0001', message = 'version_conflict: The request changed before this action was applied';
  end if;
  if v_request.status <> 'submitted' then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Only submitted work can be replaced';
  end if;
  if v_request.cancellation_requested_by is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Resolve the pending cancellation before replacing work';
  end if;
  select * into v_target from public.submissions
    where id = (p_payload->>'submissionId')::uuid and request_id = v_request.id for update;
  if not found or v_target.replaced_at is not null then
    raise exception using errcode = 'P0001', message = 'invalid_transition: Only the current submission can be replaced';
  end if;
  select * into v_agreement from public.agreements where id = v_target.agreement_id for update;
  if not found or v_agreement.status <> 'signed'
    or v_target.agreement_version <> v_agreement.version then
    raise exception using errcode = 'P0001', message = 'invalid_transition: The submission no longer matches the current agreement';
  end if;
  v_limit := (v_agreement.terms->>'revisionLimit')::integer;
  if v_target.version > v_limit then
    raise exception using errcode = 'P0001', message = 'revision_limit: The agreed revision limit allows no further replacements';
  end if;
  select b.collaboration_mode into v_mode from public.briefs b where b.id = v_request.brief_id;
  if not found then raise exception using errcode = 'P0001', message = 'request_not_found: The brief is no longer available'; end if;
  v_files := p_payload->'files';
  if (v_mode = 'skill_exchange') <> (jsonb_array_length(v_files) = 0) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Deliverable files do not match the agreement mode';
  end if;
  update public.submissions set replaced_at = now() where id = v_target.id;
  insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by, replaces_submission_id)
    values (v_request.id, v_agreement.id, v_agreement.version, v_target.version + 1,
      public.marketplace_trim_text(p_payload->>'notes'), p_actor, v_target.id)
    returning * into v_submission;
  v_files := public.marketplace_attach_submission_files(v_submission.id, v_request.id, p_actor, v_files);
  update public.requests set completion_confirmed_by = null,
    version = version + 1, updated_at = now() where id = v_request.id returning * into v_request;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, metadata, correlation_id)
    values (p_actor, 'submission.replace', 'submission', v_submission.id::text,
      jsonb_build_object('submissionVersion', v_submission.version, 'status', v_request.status), p_correlation_id);
  insert into public.analytics_events (actor_id, name, properties)
    values (p_actor, 'submission_created', jsonb_build_object('requestId', v_request.id,
      'version', v_submission.version));
  perform public.marketplace_collaboration_notify(v_request.sender_id, 'submission_updated', 'Submission updated',
    'Your collaborator replaced the submitted delivery.', v_request.id,
    'submission_updated:' || v_request.id::text || ':' || v_submission.id::text);
  v_result := jsonb_build_object('status', 201, 'body', jsonb_build_object('ok', true,
    'submission', to_jsonb(v_submission) || jsonb_build_object('files', v_files), 'requestVersion', v_request.version));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception or check_violation or not_null_violation then
  raise exception using errcode = 'P0001', message = 'invalid_submission: Submission fields are invalid';
end;
$$;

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
  insert into public.analytics_events (actor_id, name, properties)
    values (p_actor,
      -- Both values are enumerated rather than using a catch-all else: analytics_events.name is
      -- not null (0002_jobs_analytics.sql:4), so a status this RPC does not recognise fails the
      -- insert instead of being counted as verification_rejected. 0011_jobs_worker.sql:171 already
      -- limits the decision to these two, so today the else branch is unreachable.
      case v_case.status::text when 'approved' then 'verification_approved'
        when 'rejected' then 'verification_rejected' end,
      jsonb_build_object('caseId', v_case.id));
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

-- ---------------------------------------------------------------------------
-- Grants are unchanged: create or replace function keeps the existing ACL, and every
-- function redefined here was already service-only through the revoke block at the end
-- of its own migration. The next census re-measures execute for public, anon and
-- authenticated rather than trusting that reasoning.
--
-- marketplace_block_write is deliberately NOT redefined here, although the plan named it as an eighth
-- owner. The pre-apply body diff (t13-body-diff.cjs against t13-r1-source-preapply.log) showed the only
-- difference between the drafted body and the live one was that event's properties column:
-- 0009_trust.sql:470-471 already emits block_created with jsonb_build_object('blockedUserId', v_target),
-- and the draft reduced it to '{}' — silent data loss in an event that shipped with Task 9. The trust
-- suite counts that metric today (tests/marketplace-trust.test.mjs:496) and the metrics suite pins its
-- property (tests/marketplace-metrics.test.mjs:374-375). Dropping the redefinition keeps the shipped
-- contract and keeps this migration strictly additive. The four events that already ship
-- (collaboration_completed from 0008, review_created, report_created and block_created from 0009) are
-- locked by tests in this task rather than re-emitted.
--
-- Supersession map: each function below replaces an earlier definition, so the earlier file is NOT the
-- live body on a project that has applied this migration. Reading only the file that introduced a
-- function now gives a body without its analytics insert:
--   marketplace_brief_create          0006_briefs.sql:154         -> this file:28
--   marketplace_request_create        0007_collaboration.sql:239  -> this file:276
--   marketplace_request_transition    0007_collaboration.sql:333  -> this file:372
--   marketplace_agreement_sign        0008_agreements.sql:453     -> this file:461
--   marketplace_submission_create     0008_agreements.sql:627     -> this file:562
--   marketplace_submission_replace    0008_agreements.sql:706     -> this file:641
--   marketplace_verification_decide   0011_jobs_worker.sql:377    -> this file:731
-- Two of those originals -- 0006_briefs.sql:154 and 0011_jobs_worker.sql:377 -- are CREATE OR REPLACE FUNCTION,
-- so re-applying either file after this one silently restores a body with no analytics insert; the other five
-- are plain CREATE FUNCTION and raise 42722 duplicate_function instead, which fails loudly. Either way the live
-- body is verifiable with pg_get_functiondef rather than by reading any one migration.
