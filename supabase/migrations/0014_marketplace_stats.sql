-- Task 21: the numbers an operator needs to run the exchange.
--
-- Why a function and not a set of REST reads: every figure below is a group-by over the whole table,
-- and the tables are RLS-closed to anon/authenticated, so a browser-side roll-up is impossible. One
-- round trip also keeps the sections arithmetically consistent — six separate counts issued over time
-- can disagree with each other, and a moderator acting on a disagreeing tally is worse than no tally.
--
-- Why these numbers: 0012 writes analytics_events rows inside the transactional RPCs and nothing has
-- ever read them. This read deliberately aggregates the live business tables instead of the event log,
-- because a member, listing, brief or request that exists is the fact; an event is a note about a write
-- that may have been made before the metrics existed. analytics_events stays what 0012 intended it to
-- be: an append-only audit of emissions, not the source of truth for a dashboard.
--
-- Privacy contract this function must not break: nothing here leaves a per-member identifier. Roles and
-- cities are reported because the operator routed the marketplace around them, and both are already
-- public-directory fields; every other section is a bare count. No email, slug, headline, bio, skill,
-- verification path, message, or budget figure of an individual is returned, and no section is keyed by
-- anything that could be joined back to one person.
--
-- Access: moderators and admins only, and only the service role can reach the function at all. The
-- in-body test is defence in depth for a call made by an operator with the service key; the router
-- guard in admin.ts is what a browser session hits.

create or replace function public.marketplace_stats(p_actor uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_actor public.marketplace_users%rowtype;
begin
  select * into v_actor from public.marketplace_users where id = p_actor;
  if not found or v_actor.role not in ('moderator','admin')
    or v_actor.suspended_at is not null or v_actor.deletion_requested_at is not null
    or v_actor.deletion_completed_at is not null then
    raise exception using errcode = 'P0001', message = 'forbidden: Moderator access is required';
  end if;

  return jsonb_build_object(
    'generatedAt', now(),
    'members', (
      select jsonb_build_object(
        'total', count(*),
        'attested', count(*) filter (where adult_attested_at is not null),
        'suspended', count(*) filter (where suspended_at is not null),
        'deletionRequested', count(*) filter (where deletion_requested_at is not null),
        'byVerificationStatus', jsonb_build_object(
          'pending', count(*) filter (where verification_status = 'pending'),
          'approved', count(*) filter (where verification_status = 'approved'),
          'rejected', count(*) filter (where verification_status = 'rejected')),
        'byRole', jsonb_build_object(
          'member', count(*) filter (where role = 'member'),
          'moderator', count(*) filter (where role = 'moderator'),
          'admin', count(*) filter (where role = 'admin')))
      from public.marketplace_users),
    'growth', (
      select jsonb_build_object(
        'last7', count(*) filter (where created_at >= now() - interval '7 days'),
        'last30', count(*) filter (where created_at >= now() - interval '30 days'),
        'last90', count(*) filter (where created_at >= now() - interval '90 days'),
        'approvedLast30', count(*) filter (where verification_status = 'approved'
                                         and updated_at >= now() - interval '30 days'))
      from public.marketplace_users),
    -- A listing counts as published only at visibility = 'public', which is the state the directory
    -- serves; 'pending' is waiting on an approvable work sample, not on an operator.
    'profiles', (
      select jsonb_build_object(
        'total', count(*),
        'published', count(*) filter (where visibility = 'public'),
        'pending', count(*) filter (where visibility = 'pending'),
        'private', count(*) filter (where visibility = 'private'),
        'suspended', count(*) filter (where visibility = 'suspended'),
        'available', count(*) filter (where visibility = 'public' and availability_status = 'available'),
        'byMode', jsonb_build_object(
          'skillExchange', count(*) filter (where 'skill_exchange' = any(collaboration_modes)),
          'barter', count(*) filter (where 'barter' = any(collaboration_modes)),
          'paid', count(*) filter (where 'paid' = any(collaboration_modes))),
        'byRole', (
          select coalesce(jsonb_agg(jsonb_build_object('role', r.label, 'count', x.n)
                                    order by x.n desc, r.label), '[]'::jsonb)
          from (select pr.role_id, count(distinct pr.profile_id) as n
                from public.profile_roles pr join public.talent_profiles p on p.id = pr.profile_id
                where p.visibility = 'public' group by pr.role_id) x
          join public.roles r on r.id = x.role_id),
        'byCity', (
          select coalesce(jsonb_agg(jsonb_build_object('city', y.city, 'count', y.n)
                                    order by y.n desc, y.city), '[]'::jsonb)
          from (select coalesce(nullif(btrim(p.city), ''), 'Unspecified') as city, count(*) as n
                from public.talent_profiles p where p.visibility = 'public' group by 1) y))
      from public.talent_profiles),
    'verification', (
      select jsonb_build_object(
        'total', count(*),
        'pending', count(*) filter (where status = 'pending'),
        'awaitingEvidence', count(*) filter (where status = 'pending' and storage_path is null),
        'approved', count(*) filter (where status = 'approved'),
        'rejected', count(*) filter (where status = 'rejected'),
        'oldestPendingSeconds', floor(extract(epoch from
          (now() - min(created_at) filter (where status = 'pending')))))
      from public.verification_cases),
    'briefs', (
      select jsonb_build_object(
        'total', count(*),
        'open', count(*) filter (where status = 'published'),
        'draft', count(*) filter (where status = 'draft'),
        'closed', count(*) filter (where status = 'closed'),
        'byMode', jsonb_build_object(
          'skillExchange', count(*) filter (where collaboration_mode = 'skill_exchange'),
          'barter', count(*) filter (where collaboration_mode = 'barter'),
          'paid', count(*) filter (where collaboration_mode = 'paid')),
        'paidWithBudget', count(*) filter (where collaboration_mode = 'paid' and budget_min is not null),
        'inviteOnly', count(*) filter (where visibility = 'invite_only'),
        'dueWithin7Days', count(*) filter (where status = 'published' and deadline between current_date and current_date + 7))
      from public.briefs),
    'requests', (
      select jsonb_build_object(
        'total', count(*),
        'active', count(*) filter (where status = 'active'),
        'submitted', count(*) filter (where status = 'submitted'),
        'completed', count(*) filter (where status = 'completed'),
        'disputed', count(*) filter (where status = 'disputed'),
        'awaitingSignature', count(*) filter (where status = 'agreement_pending'),
        'byStatus', jsonb_build_object(
          'sent', count(*) filter (where status = 'sent'),
          'agreementPending', count(*) filter (where status = 'agreement_pending'),
          'active', count(*) filter (where status = 'active'),
          'submitted', count(*) filter (where status = 'submitted'),
          'completed', count(*) filter (where status = 'completed'),
          'declined', count(*) filter (where status = 'declined'),
          'withdrawn', count(*) filter (where status = 'withdrawn'),
          'cancelled', count(*) filter (where status = 'cancelled'),
          'disputed', count(*) filter (where status = 'disputed')))
      from public.requests),
    -- Portfolio is the one queue where a pending row is a member waiting on a decision rather than a
    -- moderator waiting on a report, so it is reported separately from moderation_cases.
    'portfolio', (
      select jsonb_build_object(
        'total', count(*),
        'byKind', jsonb_build_object(
          'image', count(*) filter (where kind = 'image'),
          'video', count(*) filter (where kind = 'video'),
          'link', count(*) filter (where kind = 'link')),
        'pending', count(*) filter (where moderation_status = 'pending'),
        'approved', count(*) filter (where moderation_status = 'approved'),
        'rejected', count(*) filter (where moderation_status = 'rejected'),
        'hidden', count(*) filter (where moderation_status = 'hidden'),
        'profilesWithApprovedWork', (select count(distinct pi.profile_id)
          from public.portfolio_items pi where pi.moderation_status = 'approved'))
      from public.portfolio_items),
    'moderation', (
      select jsonb_build_object(
        'openCases', count(*) filter (where status = 'open'),
        'reviewingCases', count(*) filter (where status = 'reviewing'),
        'resolvedCases', count(*) filter (where status = 'resolved'),
        'dismissedCases', count(*) filter (where status = 'dismissed'),
        'correctionsPending', (select count(*) from public.review_corrections where status = 'pending'),
        'activeMessageGrants', (select count(*) from public.moderator_message_access
                                where expires_at > now() and revoked_at is null),
        'contentTakedownsActive', (select count(*) from public.content_takedowns
                                   where restored_at is null))
      from public.moderation_cases),
    'jobs', (
      select jsonb_build_object(
        'pending', count(*) filter (where status = 'pending'),
        'running', count(*) filter (where status = 'running'),
        'failed', count(*) filter (where status = 'failed'),
        'done', count(*) filter (where status = 'done'),
        'exhausted', count(*) filter (where status = 'failed' and attempts >= 5),
        'byType', jsonb_build_object(
          'notification', count(*) filter (where type = 'notification'),
          'retentionDelete', count(*) filter (where type = 'retention_delete'),
          'storageDelete', count(*) filter (where type = 'storage_delete')))
      from public.jobs),
    'reviews', (
      select jsonb_build_object(
        'published', count(*) filter (where status = 'published'),
        'hidden', count(*) filter (where status = 'hidden'),
        'averageRating', round(avg(rating) filter (where status = 'published')::numeric, 2),
        'last30', count(*) filter (where created_at >= now() - interval '30 days'))
      from public.reviews)
  );
end;
$$;

comment on function public.marketplace_stats(uuid) is
  'Moderator-only aggregate read of the marketplace. Counts and grouped counts only; no member identifier leaves it.';

revoke all on function public.marketplace_stats(uuid) from public, anon, authenticated;
grant execute on function public.marketplace_stats(uuid) to service_role;
