-- Task 21: the work panel on a member's own listing needs the two writes no existing RPC covers — putting a
-- work sample in a different position, and taking one back down. Both are owner-scoped and open to an
-- attested adult account, matching marketplace_portfolio_add as 0013_direct_registration.sql redefined it:
-- recording your own work is not a public act. Publishing, discovery, briefs, requests and agreements still
-- require verification_status = 'approved' (0004 marketplace_profile_publish, marketplace_is_verified).
--
-- Removing a work sample also removes the file it points at. The object cannot be deleted here: this
-- transaction runs before the row is gone, and a later rollback would leave a member's file deleted with the
-- work sample still listed. It is handed to the worker as the same storage_delete job the account-deletion
-- path already queues (0010_privacy.sql:644, consumed by marketplace-worker/index.ts:123), and the upload
-- grant is dropped in the same statement so no row keeps pointing at a path that is on its way out of the
-- bucket. A link item has no file, so nothing is queued for it.
--
-- Ordering is stored in the existing portfolio_items.sort_order column that 0004:56 and 0006:551 already
-- index, and portfolio.list already sorts by it, so this migration adds no column and no index.

create or replace function public.marketplace_validate_portfolio_remove_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Removal payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['itemId']
    or jsonb_typeof(p_payload->'itemId') <> 'string'
    or (p_payload->>'itemId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Removal fields are invalid';
  end if;
end;
$$;

-- A partial list is refused rather than guessed at: merging the given ids into the positions the member
-- left out would reorder rows they did not look at, so the payload has to name every work sample once.
create or replace function public.marketplace_validate_portfolio_reorder_payload(p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_keys text[];
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Ordering payload must be an object';
  end if;
  select array_agg(object_key order by object_key) into v_keys from jsonb_object_keys(p_payload) k(object_key);
  if v_keys is distinct from array['itemIds','profileId']
    or jsonb_typeof(p_payload->'profileId') <> 'string'
    or (p_payload->>'profileId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    or jsonb_typeof(p_payload->'itemIds') <> 'array'
    or jsonb_array_length(p_payload->'itemIds') not between 1 and 50
    or exists (
      select 1 from jsonb_array_elements_text(p_payload->'itemIds') entered(value)
      where entered.value !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    ) then
    raise exception using errcode = 'P0001', message = 'invalid_submission: Ordering fields are invalid';
  end if;
end;
$$;

create or replace function public.marketplace_portfolio_remove(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
  v_item public.portfolio_items%rowtype;
  v_owner uuid;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_portfolio_remove');
  perform public.marketplace_validate_portfolio_remove_payload(p_payload);
  if not public.marketplace_can_enter(p_actor) then
    raise exception using errcode = 'P0001', message = 'attestation_required: An adult with an active account is required';
  end if;
  v_result := public.marketplace_idempotency_begin(p_actor, p_route, p_key, p_request_hash);
  if v_result is not null then return v_result; end if;
  select * into v_item from public.portfolio_items
    where id = (p_payload->>'itemId')::uuid for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'portfolio_not_found: The work sample was not found';
  end if;
  select user_id into v_owner from public.talent_profiles where id = v_item.profile_id for update;
  if v_owner is distinct from p_actor then
    raise exception using errcode = 'P0001', message = 'forbidden: This work sample is not yours';
  end if;
  if v_item.storage_path is not null then
    perform public.marketplace_enqueue_job('storage_delete',
      jsonb_build_object('bucket', 'portfolio-private', 'path', v_item.storage_path),
      'storage_delete:portfolio-private:' || v_item.storage_path);
    delete from public.media_upload_grants
      where bucket = 'portfolio-private' and path = v_item.storage_path and user_id = p_actor;
  end if;
  delete from public.portfolio_items where id = v_item.id;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'portfolio.remove', 'portfolio_item', v_item.id::text, p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true, 'itemId', v_item.id));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
end;
$$;

create or replace function public.marketplace_portfolio_reorder(
  p_actor uuid, p_route text, p_key text, p_request_hash text, p_payload jsonb, p_correlation_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_result jsonb;
  v_profile public.talent_profiles%rowtype;
  v_entered integer;
  v_distinct integer;
  v_foreign integer;
  v_own integer;
begin
  perform public.marketplace_validate_collaboration_control(p_actor, p_route, p_key, p_request_hash, p_correlation_id, 'marketplace_portfolio_reorder');
  perform public.marketplace_validate_portfolio_reorder_payload(p_payload);
  if not public.marketplace_can_enter(p_actor) then
    raise exception using errcode = 'P0001', message = 'attestation_required: An adult with an active account is required';
  end if;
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
  -- v_foreign is an id from another member's listing; v_own <> v_distinct is a list that omits or repeats
  -- one of the profile's own samples. Both answer the same way, because neither can be applied as an order.
  select jsonb_array_length(p_payload->'itemIds'),
         count(distinct entered.value),
         count(*) filter (where i.id is null)
    into v_entered, v_distinct, v_foreign
    from jsonb_array_elements_text(p_payload->'itemIds') entered(value)
      left join public.portfolio_items i on i.id = entered.value::uuid and i.profile_id = v_profile.id;
  select count(*)::int into v_own from public.portfolio_items where profile_id = v_profile.id;
  if v_entered <> v_distinct or v_foreign <> 0 or v_distinct <> v_own then
    raise exception using errcode = 'P0001', message = 'invalid_submission: The work sample list does not match this profile';
  end if;
  with entered as (
    select ordinality::int - 1 as ord, value::uuid as id
      from jsonb_array_elements_text(p_payload->'itemIds') with ordinality
  )
  update public.portfolio_items i set sort_order = entered.ord, updated_at = now()
    from entered where i.id = entered.id and i.profile_id = v_profile.id;
  insert into public.audit_events (actor_id, action, subject_type, subject_id, correlation_id)
    values (p_actor, 'portfolio.reorder', 'talent_profile', v_profile.id::text, p_correlation_id);
  v_result := jsonb_build_object('status', 200, 'body', jsonb_build_object('ok', true,
    'items', coalesce((select jsonb_agg(row_to_json(i)) from (
      select * from public.portfolio_items where profile_id = v_profile.id
        order by sort_order, created_at, id) i), '[]'::jsonb)));
  perform public.marketplace_idempotency_finish(p_actor, p_route, p_key, v_result);
  return v_result;
exception when data_exception then
  raise exception using errcode = 'P0001', message = 'invalid_submission: The work sample list does not match this profile';
end;
$$;

revoke all on function public.marketplace_validate_portfolio_remove_payload(jsonb),
  public.marketplace_validate_portfolio_reorder_payload(jsonb),
  public.marketplace_portfolio_remove(uuid,text,text,text,jsonb,text),
  public.marketplace_portfolio_reorder(uuid,text,text,text,jsonb,text)
  from public, anon, authenticated;
grant execute on function public.marketplace_validate_portfolio_remove_payload(jsonb),
  public.marketplace_validate_portfolio_reorder_payload(jsonb),
  public.marketplace_portfolio_remove(uuid,text,text,text,jsonb,text),
  public.marketplace_portfolio_reorder(uuid,text,text,text,jsonb,text)
  to service_role;

comment on function public.marketplace_portfolio_remove(uuid,text,text,text,jsonb,text) is
  'Owner-only removal of one work sample; queues storage_delete for its file and releases the upload grant.';
comment on function public.marketplace_portfolio_reorder(uuid,text,text,text,jsonb,text) is
  'Owner-only rewrite of portfolio_items.sort_order; the payload must name every work sample exactly once.';
