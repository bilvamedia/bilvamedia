-- 0016: the discovery board's card art.
--
-- A board page lists up to 50 profiles, and each tile wants the same still its one-sheet opens with. Reading
-- that per card is 50 queries through the same RLS door the profile page already uses; this returns one row
-- per profile in a single read, using the ordering portfolio.list already publishes so the tile and the
-- hero never disagree about which still is the member's key art.
--
-- SECURITY INVOKER on purpose: the read must be filtered by "verified adults read approved public
-- portfolio" (0006:147), not by a definer that could see every member's unreviewed work. A profile the
-- caller cannot read simply produces no row.

create or replace function public.marketplace_profile_key_art(p_profile_ids uuid[])
returns table (profile_id uuid, storage_path text)
language sql stable
set search_path = ''
as $$
  select distinct on (pi.profile_id) pi.profile_id, pi.storage_path
  from public.portfolio_items pi
  where pi.profile_id = any (p_profile_ids)
    and pi.kind = 'image'
    and pi.moderation_status = 'approved'
    and pi.storage_path is not null
  order by pi.profile_id, pi.sort_order, pi.created_at, pi.id;
$$;

revoke all on function public.marketplace_profile_key_art(uuid[]) from public, anon, authenticated;
grant execute on function public.marketplace_profile_key_art(uuid[]) to authenticated, service_role;
