-- Row-level-security and JWT-claim suite for the Takeok Talent Exchange backend.
--
-- Run with: npm run db:test  (supabase test db, which needs a local Docker-backed database)
--
-- STATUS: this pgTAP harness has never been executed, because the environment it was authored in has no
-- Docker daemon, so `supabase test db` cannot start the local database, and the hosted development project has
-- no pgtap extension. Every EXPECTATION below was however executed on 2026-12-08 against that hosted project:
-- .superpowers/sdd/.../t13-r6-rls-probe.sql rebuilds these fixtures and probes inside one transaction that
-- never commits, and t13-r6-rls-verify.cjs parses the expectations out of THIS file at run time and diffs all
-- 46 of them (41 `is` + 5 `ok`) against the live result. The authoritative round is t13-r6e-rls.log:
-- RLSVERIFY_EXIT=0 with 37 of 37 functional probes matched, 16 policies, 11 readable tables, 6 contexts, plus
-- the anon EXECUTE denial read straight from the dump, and RESIDUE_ROWS=0 proves nothing persisted. That log's
-- `# suite =` banner line pins the sha256 prefix and line count of the exact bytes it parsed, so no prose here
-- has to restate them; t13-r6{,b,c,d}-rls.log are the earlier revisions of the same proof, kept so each rerun
-- stays attributable. Running that comparison is what exposed the pg_policies.permissive type error in the
-- foreign-policy assertion, so the numbers are verified while the wrapper (ok/is/no_plan/finish under psql) is
-- the only part still taken on faith.
--
-- Design notes:
--   * Everything happens inside one transaction that is rolled back, so no fixture row can leak.
--   * Assertions always run as the superuser, because pgTAP writes its results into the extension
--     schema. The role-switched reads therefore record their counts into a temp table that the
--     authenticated role is granted access to, and the assertion compares the recorded number.
--   * Counts are asserted rather than row existence, so a wrong expectation fails loudly instead of
--     silently producing zero assertions.
--   * Denial-by-privilege is asserted through has_table_privilege/has_function_privilege, never by
--     triggering an error, because an error would abort the psql script before the report.

begin;

create extension if not exists pgtap with schema extensions;
set local search_path to extensions, public, auth;

select no_plan();

-- ---------------------------------------------------------------------------
-- Fixtures. Five principals covering every arm of the two policy predicates:
--   can_enter  = adult_attested_at, not suspended, not deleting
--   is_verified = can_enter + verification_status = 'approved'
-- The after-insert trigger on auth.users creates the marketplace_users row, so membership is
-- shaped with UPDATE rather than INSERT.
-- ---------------------------------------------------------------------------

create temp table probe (ctx text not null, k text not null, n bigint not null);
grant all on table pg_temp.probe to authenticated;

insert into auth.users (id, email) values
  ('11111111-1111-4111-8111-111111111111', 'pgtap-provider@takeok.test'),
  ('22222222-2222-4222-8222-222222222222', 'pgtap-viewer@takeok.test'),
  ('33333333-3333-4333-8333-333333333333', 'pgtap-pending@takeok.test'),
  ('44444444-4444-4444-8444-444444444444', 'pgtap-outsider@takeok.test'),
  ('55555555-5555-4555-8555-555555555555', 'pgtap-suspended@takeok.test');

-- Task 21: none of these principals carries invited_at. Direct registration means the pilot invitation is
-- unset for a normal account, so a passing suite also proves the policies no longer read it.
update public.marketplace_users
  set verification_status = 'approved', adult_attested_at = now()
  where id in ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222');
-- Attested but still pending identity review: may enter, may not be treated as verified.
update public.marketplace_users
  set adult_attested_at = now()
  where id = '33333333-3333-4333-8333-333333333333';
-- 4444... deliberately keeps adult_attested_at null: an account that has never attested.
update public.marketplace_users
  set verification_status = 'approved', adult_attested_at = now(), suspended_at = now()
  where id = '55555555-5555-4555-8555-555555555555';

insert into public.roles (id, label, description) values
  ('pgtap-rls-role', 'Editor', 'Row-level security fixture role');
insert into public.skills (id, role_id, label) values
  ('pgtap-rls-skill', 'pgtap-rls-role', 'Row-level security fixture skill');

insert into public.talent_profiles (id, user_id, slug, headline, bio, city, languages, collaboration_modes, availability, visibility) values
  ('60000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   'pgtap-provider-public', 'Provider fixture headline', 'Provider fixture bio', 'Hyderabad',
   array['en-IN'], '{"skill_exchange"}'::public.collaboration_mode[], 'Provider fixture availability', 'public'),
  ('60000000-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222',
   'pgtap-viewer-private', 'Viewer fixture headline', 'Viewer fixture bio', 'Pune',
   array['en-IN'], '{"skill_exchange"}'::public.collaboration_mode[], 'Viewer fixture availability', 'private');

insert into public.profile_roles (profile_id, role_id) values
  ('60000000-0000-4000-8000-000000000001', 'pgtap-rls-role');
insert into public.profile_skills (profile_id, skill_id) values
  ('60000000-0000-4000-8000-000000000001', 'pgtap-rls-skill');

insert into public.briefs (id, owner_id, title, description, role_ids, skill_ids, deliverables,
  acceptance_criteria, deadline, city, languages, collaboration_mode, usage_rights, attribution,
  cancellation_terms, visibility, status) values
  ('70000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   'Published fixture brief', 'Published fixture description', array['pgtap-rls-role'],
   array['pgtap-rls-skill'], 'One edited reel', 'Approved reel', date '2027-01-31', 'Hyderabad',
   array['en-IN'], 'skill_exchange', 'Fixture usage rights', 'Fixture attribution',
   'Fixture cancellation terms', 'verified', 'published'),
  ('70000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   'Draft fixture brief', 'Draft fixture description', array['pgtap-rls-role'],
   array['pgtap-rls-skill'], 'One edited reel', 'Approved reel', date '2027-01-31', 'Hyderabad',
   array['en-IN'], 'skill_exchange', 'Fixture usage rights', 'Fixture attribution',
   'Fixture cancellation terms', 'invite_only', 'draft');

insert into public.blocks (blocker_id, blocked_id) values
  ('11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333');

insert into public.notifications (user_id, type, title, body, link, dedupe_key) values
  ('11111111-1111-4111-8111-111111111111', 'pgtap_fixture', 'Fixture title', 'Fixture body',
   '/talent/requests/70000000-0000-4000-8000-000000000001', 'pgtap-rls-notification');

insert into public.verification_cases (user_id, status) values
  ('11111111-1111-4111-8111-111111111111', 'pending');

insert into public.portfolio_items (id, profile_id, kind, external_url, title, rights_declared_at, moderation_status) values
  ('80000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000001', 'link',
   'https://takeok.example/fixture-one', 'Fixture one', now(), 'approved'),
  ('80000000-0000-4000-8000-000000000002', '60000000-0000-4000-8000-000000000002', 'link',
   'https://takeok.example/fixture-two', 'Fixture two', now(), 'pending');

-- ---------------------------------------------------------------------------
-- Structural expectations, read straight from the catalog.
-- ---------------------------------------------------------------------------

select ok(
  not exists (
    select 1 from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity is not true
  ),
  'every table in the exposed public schema has row level security enabled'
);

select ok(
  (
    select count(*) from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'
       and has_table_privilege('anon', c.oid, 'select')
  ) = 0,
  'the anon role can read no marketplace table at all'
);

select is(
  (
    select array_agg(c.relname::text order by c.relname) from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'
       and has_table_privilege('authenticated', c.oid, 'select')
  ),
  array['blocks', 'briefs', 'marketplace_users', 'notifications', 'portfolio_items',
        'profile_roles', 'profile_skills', 'roles', 'skills', 'talent_profiles',
        'verification_cases'],
  'authenticated holds select on exactly the eleven discoverable read tables'
);

select ok(
  (select count(*) from pg_policies where schemaname = 'public' and cmd <> 'SELECT') = 0,
  'no policy grants a write: every mutation must go through a service-role RPC'
);

-- pg_policies.permissive is a text column ('PERMISSIVE'/'RESTRICTIVE'), not a boolean: `permissive is not
-- true` fails with 42804 rather than returning rows, which is why this compares against the literal.
select ok(
  (
    select count(*) from pg_policies
     where schemaname = 'public'
       and (permissive <> 'PERMISSIVE' or array_to_string(roles, ',') <> 'authenticated')
  ) = 0,
  'every policy is permissive and applies only to the authenticated role'
);

select is(
  (select array_agg(policyname::text order by policyname) from pg_policies where schemaname = 'public'),
  array['active users read own blocks', 'active users read own notifications',
        'curated adults read taxonomy', 'curated adults read skills',
        'curated users read own verification', 'owners read own portfolio items',
        'users read own briefs', 'users read own membership', 'users read own profile',
        'users read own profile roles', 'users read own profile skills',
        'verified adults read approved public portfolio', 'verified adults read public profile roles',
        'verified adults read public profile skills', 'verified adults read public profiles',
        'verified adults read visible briefs'],
  'the policy inventory is exactly the sixteen read paths the migrations create'
);

select is(
  array[
    has_function_privilege('authenticated', 'public.marketplace_can_enter(uuid)', 'execute'),
    has_function_privilege('authenticated', 'public.marketplace_is_verified(uuid)', 'execute'),
    has_function_privilege('authenticated', 'public.marketplace_require_verified(uuid)', 'execute'),
    has_function_privilege('authenticated', 'public.marketplace_current_user_can_enter()', 'execute'),
    has_function_privilege('authenticated', 'public.marketplace_public_profile_visible(uuid)', 'execute'),
    has_function_privilege('authenticated', 'public.marketplace_brief_visible(uuid)', 'execute')
  ]::text[],
  array['false', 'false', 'false', 'true', 'true', 'true']::text[],
  'actor-keyed helpers stay service-only while the policy-evaluation helpers stay callable'
);

select ok(
  not has_function_privilege('anon', 'public.marketplace_current_user_can_enter()', 'execute'),
  'anon cannot call the eligibility helpers either'
);

-- ---------------------------------------------------------------------------
-- Functional expectations, measured under the authenticated role with a JWT subject claim.
-- ---------------------------------------------------------------------------

-- Provider: the verified owner of almost every fixture row.
set local role authenticated;
set local request.jwt.claims = '{"sub": "11111111-1111-4111-8111-111111111111"}';
insert into pg_temp.probe (ctx, k, n) values
  ('provider', 'membership_total', (select count(*) from public.marketplace_users)),
  ('provider', 'other_membership', (select count(*) from public.marketplace_users
                                     where id = '22222222-2222-4222-8222-222222222222')),
  ('provider', 'taxonomy_roles', (select count(*) from public.roles where id = 'pgtap-rls-role')),
  ('provider', 'taxonomy_skills', (select count(*) from public.skills where id = 'pgtap-rls-skill')),
  ('provider', 'profiles_total', (select count(*) from public.talent_profiles)),
  ('provider', 'profile_roles_total', (select count(*) from public.profile_roles)),
  ('provider', 'profile_skills_total', (select count(*) from public.profile_skills)),
  ('provider', 'briefs_total', (select count(*) from public.briefs)),
  ('provider', 'blocks_total', (select count(*) from public.blocks)),
  ('provider', 'notifications_total', (select count(*) from public.notifications)),
  ('provider', 'verification_total', (select count(*) from public.verification_cases)),
  ('provider', 'portfolio_total', (select count(*) from public.portfolio_items));
reset role;

select is(n, 1::bigint, 'a verified owner reads exactly their own membership row') from pg_temp.probe where ctx = 'provider' and k = 'membership_total';
select is(n, 0::bigint, 'membership rows of other users stay invisible') from pg_temp.probe where ctx = 'provider' and k = 'other_membership';
select is(n, 1::bigint, 'an entered adult reads the curated role taxonomy') from pg_temp.probe where ctx = 'provider' and k = 'taxonomy_roles';
select is(n, 1::bigint, 'an entered adult reads the curated skill taxonomy') from pg_temp.probe where ctx = 'provider' and k = 'taxonomy_skills';
select is(n, 1::bigint, 'the provider reads their own profile and nobody else''s') from pg_temp.probe where ctx = 'provider' and k = 'profiles_total';
select is(n, 1::bigint, 'profile roles follow the same single-row visibility') from pg_temp.probe where ctx = 'provider' and k = 'profile_roles_total';
select is(n, 1::bigint, 'profile skills follow the same single-row visibility') from pg_temp.probe where ctx = 'provider' and k = 'profile_skills_total';
select is(n, 2::bigint, 'an owner reads both their published and their draft brief regardless of visibility') from pg_temp.probe where ctx = 'provider' and k = 'briefs_total';
select is(n, 1::bigint, 'blocks are readable only by the blocker') from pg_temp.probe where ctx = 'provider' and k = 'blocks_total';
select is(n, 1::bigint, 'notifications are readable only by their recipient') from pg_temp.probe where ctx = 'provider' and k = 'notifications_total';
select is(n, 1::bigint, 'a verification case is readable only by its subject') from pg_temp.probe where ctx = 'provider' and k = 'verification_total';
select is(n, 1::bigint, 'the provider reads only their own portfolio item') from pg_temp.probe where ctx = 'provider' and k = 'portfolio_total';

-- Viewer: a verified stranger, so only the public discovery paths may match.
set local role authenticated;
set local request.jwt.claims = '{"sub": "22222222-2222-4222-8222-222222222222"}';
insert into pg_temp.probe (ctx, k, n) values
  ('viewer', 'provider_public_profile', (select count(*) from public.talent_profiles
                                          where id = '60000000-0000-4000-8000-000000000001')),
  ('viewer', 'profiles_total', (select count(*) from public.talent_profiles)),
  ('viewer', 'profile_roles_total', (select count(*) from public.profile_roles)),
  ('viewer', 'profile_skills_total', (select count(*) from public.profile_skills)),
  ('viewer', 'published_brief', (select count(*) from public.briefs
                                  where id = '70000000-0000-4000-8000-000000000001')),
  ('viewer', 'draft_brief', (select count(*) from public.briefs
                              where id = '70000000-0000-4000-8000-000000000002')),
  ('viewer', 'blocks_total', (select count(*) from public.blocks)),
  ('viewer', 'notifications_total', (select count(*) from public.notifications)),
  ('viewer', 'verification_total', (select count(*) from public.verification_cases)),
  ('viewer', 'approved_public_portfolio', (select count(*) from public.portfolio_items
                                            where id = '80000000-0000-4000-8000-000000000001')),
  ('viewer', 'portfolio_total', (select count(*) from public.portfolio_items));
reset role;

select is(n, 1::bigint, 'a verified adult discovers a public profile owned by a verified adult') from pg_temp.probe where ctx = 'viewer' and k = 'provider_public_profile';
select is(n, 2::bigint, 'the viewer reads the public profile plus their own private one and nothing else') from pg_temp.probe where ctx = 'viewer' and k = 'profiles_total';
select is(n, 1::bigint, 'role links become visible through the owning public profile') from pg_temp.probe where ctx = 'viewer' and k = 'profile_roles_total';
select is(n, 1::bigint, 'skill links become visible through the owning public profile') from pg_temp.probe where ctx = 'viewer' and k = 'profile_skills_total';
select is(n, 1::bigint, 'a verified adult reads a published brief with verified visibility') from pg_temp.probe where ctx = 'viewer' and k = 'published_brief';
select is(n, 0::bigint, 'a draft invite-only brief never reaches a non-owner') from pg_temp.probe where ctx = 'viewer' and k = 'draft_brief';
select is(n, 0::bigint, 'another user''s block list stays private') from pg_temp.probe where ctx = 'viewer' and k = 'blocks_total';
select is(n, 0::bigint, 'another user''s notifications stay private') from pg_temp.probe where ctx = 'viewer' and k = 'notifications_total';
select is(n, 0::bigint, 'another user''s verification case stays private') from pg_temp.probe where ctx = 'viewer' and k = 'verification_total';
select is(n, 1::bigint, 'an approved portfolio item on a public profile is discoverable') from pg_temp.probe where ctx = 'viewer' and k = 'approved_public_portfolio';
select is(n, 2::bigint, 'the viewer reads the approved public item plus their own pending one only') from pg_temp.probe where ctx = 'viewer' and k = 'portfolio_total';

-- Pending: may enter the marketplace, but is not verified, so no discovery path opens.
set local role authenticated;
set local request.jwt.claims = '{"sub": "33333333-3333-4333-8333-333333333333"}';
insert into pg_temp.probe (ctx, k, n) values
  ('pending', 'membership_total', (select count(*) from public.marketplace_users)),
  ('pending', 'taxonomy_roles', (select count(*) from public.roles where id = 'pgtap-rls-role')),
  ('pending', 'profiles_total', (select count(*) from public.talent_profiles)),
  ('pending', 'briefs_total', (select count(*) from public.briefs)),
  ('pending', 'portfolio_total', (select count(*) from public.portfolio_items));
reset role;

select is(n, 1::bigint, 'an awaiting-review account still reads its own membership row') from pg_temp.probe where ctx = 'pending' and k = 'membership_total';
select is(n, 1::bigint, 'entering the marketplace is enough to read the taxonomy') from pg_temp.probe where ctx = 'pending' and k = 'taxonomy_roles';
select is(n, 0::bigint, 'an unverified account cannot discover any profile') from pg_temp.probe where ctx = 'pending' and k = 'profiles_total';
select is(n, 0::bigint, 'an unverified account cannot discover any brief') from pg_temp.probe where ctx = 'pending' and k = 'briefs_total';
select is(n, 0::bigint, 'an unverified account cannot discover any portfolio item') from pg_temp.probe where ctx = 'pending' and k = 'portfolio_total';

-- Outsider: never attested, so can_enter is false and the taxonomy closes.
set local role authenticated;
set local request.jwt.claims = '{"sub": "44444444-4444-4444-8444-444444444444"}';
insert into pg_temp.probe (ctx, k, n) values
  ('outsider', 'membership_total', (select count(*) from public.marketplace_users)),
  ('outsider', 'taxonomy_roles', (select count(*) from public.roles where id = 'pgtap-rls-role')),
  ('outsider', 'profiles_total', (select count(*) from public.talent_profiles));
reset role;

select is(n, 1::bigint, 'even an unattested account reads its own membership row') from pg_temp.probe where ctx = 'outsider' and k = 'membership_total';
select is(n, 0::bigint, 'without an adult attestation the taxonomy is closed') from pg_temp.probe where ctx = 'outsider' and k = 'taxonomy_roles';
select is(n, 0::bigint, 'without an adult attestation no profile is discoverable') from pg_temp.probe where ctx = 'outsider' and k = 'profiles_total';

-- Suspended: verification is approved, so the suspension alone must close every shared read.
set local role authenticated;
set local request.jwt.claims = '{"sub": "55555555-5555-4555-8555-555555555555"}';
insert into pg_temp.probe (ctx, k, n) values
  ('suspended', 'membership_total', (select count(*) from public.marketplace_users)),
  ('suspended', 'taxonomy_roles', (select count(*) from public.roles where id = 'pgtap-rls-role')),
  ('suspended', 'profiles_total', (select count(*) from public.talent_profiles));
reset role;

select is(n, 1::bigint, 'a suspended account keeps access to its own membership row') from pg_temp.probe where ctx = 'suspended' and k = 'membership_total';
select is(n, 0::bigint, 'suspension revokes taxonomy reads even when verification is approved') from pg_temp.probe where ctx = 'suspended' and k = 'taxonomy_roles';
select is(n, 0::bigint, 'suspension revokes profile discovery') from pg_temp.probe where ctx = 'suspended' and k = 'profiles_total';

-- No subject claim at all: auth.uid() is null, so every predicate must fall closed.
set local role authenticated;
set local request.jwt.claims = '{}';
insert into pg_temp.probe (ctx, k, n) values
  ('no_claims', 'membership_total', (select count(*) from public.marketplace_users)),
  ('no_claims', 'taxonomy_roles', (select count(*) from public.roles where id = 'pgtap-rls-role')),
  ('no_claims', 'profiles_total', (select count(*) from public.talent_profiles));
reset role;

select is(n, 0::bigint, 'a token without a subject reads no membership row') from pg_temp.probe where ctx = 'no_claims' and k = 'membership_total';
select is(n, 0::bigint, 'a token without a subject reads no taxonomy') from pg_temp.probe where ctx = 'no_claims' and k = 'taxonomy_roles';
select is(n, 0::bigint, 'a token without a subject reads no profiles') from pg_temp.probe where ctx = 'no_claims' and k = 'profiles_total';

select is((select count(distinct ctx) from pg_temp.probe), 6::bigint,
  'all six role contexts produced probes');

select * from finish();

rollback;
