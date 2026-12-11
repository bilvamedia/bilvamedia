# Takeok Talent Exchange — deployment and operations runbook (Phase 1)

Scope: the `/talent` marketplace backend (Supabase Postgres, two Edge Functions, four private Storage
buckets, one scheduled worker) that lives behind the existing Takeok Entertainments editorial site.
The editorial routes (`/`, `/news`, `/reviews`, `/ott`, `/songs`, `/shorts`, `/youtube`, `/collections`)
are unchanged by this system and must keep working after every marketplace deploy.

Read the status labels before acting on any command:

| Label | Meaning |
| --- | --- |
| **verified** | Ran on this branch's development project or against the checked-in source in this workspace. |
| **operator action** | Deliberately not run here: it needs a human login, a secret value, or a production target that has not been authorized. |
| **unverified here** | The command is written from the pinned CLI's own `--help`, but this environment could not execute it (no Docker, no production project). Re-verify before relying on it. |

## 1. Targets and access

| Item | Value | Status |
| --- | --- | --- |
| Development Supabase project ref | `vqftiupivwnqurdztxzi` | verified — every hosted suite in Phase 1 ran against it |
| Local Supabase project id | `d72152a3-talent-exchange` (`supabase/config.toml:5`) | verified |
| Production Supabase project | **not created** | operator action |
| Netlify site (editorial + marketplace frontend) | `https://takeok-entertainments.netlify.app` | verified URL, **currently serving the editorial site only** — the marketplace lives on `feature/talent-marketplace` and has never been published. One Vite SPA covers both (`src/App.tsx:61` routes `/talent`, `netlify.toml` has the `/* → /index.html 200` fallback), so a publish from this branch ships both; with the `VITE_*` names unset, `/talent` renders a notice rather than crashing and the editorial routes are unaffected (`marketplace/config.ts:4-19`). **Site ID is not stored in this repository** |
| Netlify site ID | obtain with `npx netlify sites:list` or the dashboard → Site configuration → Identification | operator action |
| Git remote / production branch | `https://github.com/bilvamedia/bilvamedia.git`, branch `main` (`b7506a9`) | verified |
| Feature branch | `feature/talent-marketplace` (no pull request opened in Phase 1) | verified |
| Toolchain | Node `v22.16.0`, npm `11.12.1`, Supabase CLI `2.122.1`, Deno `2.9.6` (`2.9.9` re-verified 2026-12-10 against the committed `deno.lock`) | verified 2026-12-08 via `node --version`, `npm --version`, `npx supabase --version` (identical to `node_modules/supabase`), `deno --version` |
| Node floor enforced by the repo | 22.13+ in the 22.x series, or 24+ (`scripts/check-node.mjs:4`) | verified |

Required access, held by the owner: Supabase **owner** on the production project (SQL editor, Storage,
Functions secrets, Vault), Netlify **team owner** on the site, and GitHub push rights to `main`.

**Login rule.** Every dashboard sign-in, OAuth consent, payment screen and identity confirmation is performed
by the owner personally. The assistant navigates and reads; it never submits credentials, never clicks an
authorization or purchase control, and never asks for a secret to be pasted into chat. Secret values go from
the operator's clipboard into the dashboard or secret manager, never into a conversation, shell history, a
URL, a log file, or this repository.

### 1.1 Environment and secret contract

Re-verified on the 2026-12-08 tree with `grep -rhoE '(Deno|env)\.get\("[A-Z_]+"' supabase/functions`,
`grep -rhoE 'process\.env\.[A-Z_]+' tests src` and `grep -rn "import\.meta\.env" src`.

| Name | Read by | Where it must live |
| --- | --- | --- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `INVITATION_TOKEN_SECRET`, `MARKETPLACE_ALLOWED_ORIGINS`, `MARKETPLACE_RATE_LIMIT_SALT`, `MARKETPLACE_IDENTITY_EVIDENCE_ENABLED` | the Edge Functions (`supabase/functions/marketplace/**`) | Supabase Edge secrets only |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` | the functions as **fallbacks** (`supabase/functions/marketplace/_shared/db.ts:8-9`), the Node tests, and now the browser app (`marketplace/config.ts:1-2`) | Edge secrets and Vite build inputs. The editorial `src/` tree still has **zero** `import.meta.env` reads |
| `MARKETPLACE_FUNCTIONS_URL`, `MARKETPLACE_HOSTED_DB_TESTS` | `tests/*.test.mjs` only | local test environment |
| `SUPABASE_DB_URL` | nothing in this repository reads it | operator tooling only — never printed in a log, screenshot or chat |
| `MARKETPLACE_WORKER_URL`, `MARKETPLACE_WORKER_SERVICE_KEY` | the pg_cron command text (§7 step 3) | **Vault**, not `.env` — see §7 step 2 |
| `VITE_MARKETPLACE_SITE_URL`, `VITE_MARKETPLACE_FUNCTIONS_URL` | the browser app: `marketplace/config.ts:17` and `:16`, each with a fallback (origin, and `SUPABASE_URL` + `/functions/v1`) | set both at build time when the marketplace is served from a host other than the Vite dev server |
| `MARKETPLACE_SITE_URL` | **no consumer in this repository** (searched `src/`, `marketplace/`, `supabase/`, `tests/`, `scripts/`) | server-side twin kept only as an operator convention; a deploy that stops carrying it changes no behavior |

Rules that do not change with the deployment:

- `MARKETPLACE_IDENTITY_EVIDENCE_ENABLED` stays `false` until the Phase 0 evidence policy is approved. Enabling
  it is a separate reviewed change, and no real identity evidence may be collected before that.
- `MARKETPLACE_HOSTED_DB_TESTS` is the difference between a gate that exercised the hosted runtime and one that
  silently skipped it; keep it `true` for hosted runs and never rely on a hosted case that reported `ok` while
  it was skipping (`vqftiupivwnqurdztxzi` runs had it `true`; `t11a-full-r18.log:514`/`:520` are the recorded
  hosted cases).
- `MARKETPLACE_RATE_LIMIT_SALT` and `INVITATION_TOKEN_SECRET` are independent high-entropy values; record the
  rotation, never the value.
- Do not create `.env.production.local`. If one exists, inspect ownership, move values into the secret manager,
  rotate anything exposed, and let the owner remove the file.
- `MARKETPLACE_FUNCTIONS_URL` is the browser-reachable API URL; `MARKETPLACE_WORKER_URL` is the scheduler-only
  worker URL. Never point a public client at the worker.

## 2. Local verification

Docker Desktop is required for `db:reset`, `db:test` and `functions:serve`. **This workspace has no Docker and
no WSL distribution, so those three commands are unverified here** — everything below is the intended
procedure, not a result.

Terminal A:

```bash
npm ci
npm run db:start                 # supabase start  (Docker)
npm run db:reset                 # supabase db reset — applies 0001..0012 then supabase/seed.sql
npm run functions:serve          # supabase functions serve --env-file .env.local
```

`functions serve` on CLI 2.122.1 serves **all** Functions with no positional names — verified from
`supabase functions serve --help` ("Serve all Functions locally. … Legacy Function names … All Functions are
served"). So `marketplace` and `marketplace-worker` both come up on `http://127.0.0.1:54321` without listing
them; do not pass function names (that form is legacy).

Terminal B, once A is serving:

```bash
npm run db:test                  # supabase test db — runs supabase/tests/*.test.sql
npm run functions:check          # deno check on both function entry points
node --env-file-if-exists=.env.local --test tests/*.test.mjs
npx tsc --noEmit
npm run build                    # tsc --noEmit && node scripts/build.mjs
```

The browser gate runs against a **linked hosted project**, not a local stack: `playwright.config.ts` starts only
the Vite dev server on `http://127.0.0.1:5173`, and the Edge Functions it exercises are the deployed ones
(`MARKETPLACE_FUNCTIONS_URL`). Point `.env.local` at a disposable project before running it — the cases create
profiles, briefs and collaborations there and retire them afterwards.

```bash
npm run test:marketplace:e2e       # 17 cases, serial, one worker, 390x844 viewport
```

What that suite covers, and what it does not: route separation between the editorial and marketplace trees,
discovery filtering, the non-owner view that must show no request form or provider list, the paid and barter
lifecycles from publish to review, amendment and
cancellation, moderator message access during a dispute, authorization negatives read back over the API, the admin
queue including a decision whose follow-up read fails, the member's own work shelf (add, reorder, remove, each read
back on the listing), the moderator statistics panel including its retry state, stale-response and slow-load races,
refusal announcement, and
a reduced-motion pass. axe
(`wcag2a`/`wcag2aa`/`wcag22aa`, whole violation list must be empty) runs at six points — four states inside the paid
workflow and two in the admin console, the second of which now renders the statistics plate. It is **not** a whole-site a11y audit, and because
`playwright.config.ts:26` sets one 390x844 viewport with no second project, there is **no desktop-width check** in
this repository (§17).

`npm run db:test` needs the `pgtap` extension available in the local database and runs
`supabase/tests/marketplace-rls.test.sql`. That file's **harness** has never executed, because Docker is absent
here and the hosted project has no `pgtap` extension. Its **expectations** are not unverified: Task 13 ran all
of them against the development project and diffed them back against the file (`t13-r6e-rls.log`, whose banner
pins the suite at `8190adb7 / 327 LF` — the bytes that ship:
`RLSVERIFY_EXIT=0`, 37 of 37 row-count probes matched, plus the catalog/privilege comparisons listed in §16-1,
with `RESIDUE_ROWS=0`). So treat the first local `db:test` as a check of the wrapper — fixture SQL, pgtap
macros, plan bookkeeping — and expect to correct fixtures rather than policies if it fails. If it reports a
mismatch on a *number*, that is new information about the database, not a harness quirk: stop and re-run
`t13-r6-rls-verify.cjs` before changing either file.

Two suites are opt-in by environment, verified in `tests/marketplace-test-helpers.mjs:23`:

- `MARKETPLACE_HOSTED_DB_TESTS=true` plus `SUPABASE_SERVICE_ROLE_KEY` — hosted SQL assertions.
- `VITE_SUPABASE_URL=https://vqftiupivwnqurdztxzi.supabase.co` and
  `MARKETPLACE_FUNCTIONS_URL=https://vqftiupivwnqurdztxzi.supabase.co/functions/v1/marketplace` — the exact
  approved development URLs. Any other combination skips the hosted cases rather than pointing them elsewhere.

**Never** run two hosted suites at once. They create and delete the same synthetic principals and share one
migration/lock discipline; a concurrent run voids both logs.

One hosted failure is the control plane, not the product. `linkedQuery` (`tests/marketplace-test-helpers.mjs:115`)
shells out to `supabase db query --linked`, which first *initialises a login role* against the management API. When
that step is refused, the suite reports `login role status 403` / `unexpected status 403` with
`Your account does not have the necessary privileges` and **no SQLSTATE** — so it is not a Postgres rejection and
the retry set at `tests/marketplace-test-helpers.mjs:73` deliberately does not cover it, because every 400-class
status this suite has met otherwise means the contract refused the read. Observed on 2026-12-09 against the
development project: eleven cases in one batch, then their own `cleanup` (`:391`) and the residue checks it feeds
(`:644`) failing on the rows that cleanup could not delete, and two pool-wide ordering cases reading the leftovers.
Nothing in the API was implicated — later cases in the same run passed and the identical `select 1` succeeded on a
control probe at 23:26:31Z the same evening, with no change to the project.

What to do when you see it: re-run one linked query by hand; if it returns rows, re-measure **that batch** rather
than the whole chain, and keep the failing log (renamed, not deleted) as the record of the window. A batch voided
this way is not evidence of a product failure and must not be committed as though it were green.

## 3. Migration deployment

Migrations `0001`–`0012` are the reviewed set. Verify what the target believes it has before pushing:

```bash
npx supabase link --project-ref <production-ref>
npx supabase migration list --linked
npx supabase db push --linked --dry-run
npx supabase db push --linked
npx supabase migration list --linked
```

`db push` requires `supabase_migrations.schema_migrations` on the target. The **development project has no
migration ledger**, which is why every Phase 1 change was applied with

```bash
node node_modules/supabase/dist/supabase.js db query --linked --project-ref vqftiupivwnqurdztxzi \
  --output json --file supabase/migrations/<nnnn>.sql
```

and why `db push` must not be pointed at it. On a fresh production project the ledger is empty and
`db push` applies `0001..0012` in order — that is the supported path. If a production project was ever
bootstrapped out of band, use `supabase migration repair --status applied <version>` only after the owner
confirms which versions truly ran.

`db push --help` on the pinned CLI carries a side effect worth knowing before anyone runs it: **"Push new
migrations to the remote database. Vault secrets from config.toml are updated before migrations unless
`--skip-vault` is set."** So a `db push` writes Vault secrets too, and `--dry-run` is the only form here that
touches nothing. `--include-all` applies every local migration file that the remote history table does not
know about — on the development project, whose history table does not exist, that is precisely the wrong
switch. The other relevant flags are `--include-roles` (`supabase/roles.sql`) and `--db-url`, and both
`migration list` and `db push` need either `--linked` or `--project-ref`.

Re-check the security posture after applying (all four queries are read-only):

```sql
-- every marketplace table must have row-level security on
select n.nspname, c.relname, c.relrowsecurity
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity = false;

-- policy count and shape: Phase 1 ships SELECT-only, PERMISSIVE, TO authenticated policies
select pol.polcmd::text, array_agg(role::regrole::text) as roles, count(*)
from pg_policy pol join pg_class c on c.oid = pol.polrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' group by 1, 2;

-- client roles must hold no write privilege on any public table
select grantee, table_name, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon','authenticated')
  and privilege_type <> 'SELECT';

-- transactional RPCs stay service-only; each must show exactly one signature
select p.proname, pg_get_function_identity_arguments(p.oid) as args,
       (p.proconfig::text) as config,
       coalesce(string_agg(distinct pg_get_userbyid(a.grantee), ','), '') as grantees
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
left join lateral aclexplode(p.proacl) a on a.privilege_type = 'EXECUTE'
where n.nspname = 'public' and p.proname like 'marketplace_%'
group by 1, 2, 3 order by 1;
```

Verified baseline on the development project (2026-12-08): 33 tables in `public`, all with row-level security
enabled, exactly 16 policies — all `FOR SELECT`, `TO authenticated`, `PERMISSIVE` — and `authenticated` holds
`SELECT` on exactly 11 tables while `anon` holds none. `marketplace_*` RPCs are executable only by
`postgres` and `service_role` except the four deliberate eligibility/visibility wrappers that RLS policies
call as `authenticated`.

## 4. Function deployment

CLI 2.122.1 accepts **several function names in one invocation** (`supabase functions deploy [flags]
[<Function name...>]`), so either form is correct; the separate form is listed because it is the one the plan
scoped:

```bash
npx supabase functions deploy marketplace
npx supabase functions deploy marketplace-worker
npx supabase functions list --project-ref <production-ref>      # both present and active
```

Use `--use-api` when Docker is unavailable — it bundles server-side, verified present in
`functions deploy --help`. Do **not** add `--no-verify-jwt` to the marketplace API: it authenticates the
caller itself from the request's user token.

Two deployment prerequisites found while writing this runbook: the first was closed on 2026-12-10, the second is still open:

1. **Deno dependency lock — closed 2026-12-10.** `deno.json` and `deno.lock` now sit at the repository root; there is no
   `supabase/functions/deno.json`; `supabase/functions/marketplace-worker/index.ts:2` imports
   `npm:@supabase/supabase-js@2` and `supabase/functions/marketplace/import_map.json` maps bare specifiers.
   `deno.json` maps the bare specifiers to exact versions and `deno.lock` records the resolved graph with integrity
   hashes, so the floating `@2` range the functions import now resolves to `@supabase/supabase-js@2.120.0` at bundle
   time. `deno check --frozen` passes with the lock byte-identical, and `npm run functions:check` is `FNCHECK_RC=0`
   on these bytes (`t18-static-r5.log`). Still true: `package.json` declares `"@supabase/supabase-js": "^2.0.0"` for
   the app, which `package-lock.json` resolves to `2.119.2` — a different patch of the same major than the
   functions now carry, so app and Function bundle separate copies.
2. **`supabase/config.toml` declares `[functions.marketplace] verify_jwt = false` and has no section for
   `marketplace-worker`.** The hosted default is `verify_jwt = true`, which makes the platform reject a
   bearer token it cannot parse as a JWT before the worker's own check at
   `supabase/functions/marketplace-worker/index.ts:172` ever runs. A current-format key (`sb_secret_…`) is not
   a JWT. Either add `[functions.marketplace-worker]` with `verify_jwt = false` and rely on the in-code
   service-key comparison, or confirm the project's service-role key is legacy JWT format and keep it that
   way. Decide and verify on staging: a scheduled tick that silently 401s looks identical to a dead cron.

Readiness before any smoke test — the response must come from the hosted URL, not a localhost port:

```bash
curl --fail --silent --show-error "https://<production-ref>.supabase.co/functions/v1/marketplace?action=health"
curl --silent --show-error -o /dev/null -w '%{http_code}\n' -X POST "https://<production-ref>.supabase.co/functions/v1/marketplace-worker"
```

Expected: the first returns `200` with a JSON health body; the second returns `401` (no bearer) or `405`
(wrong method), never `404`. A `404` means the Function is not deployed under that slug.

## 5. Storage verification

Exactly four buckets must exist, all private. They are created by migrations, not by the dashboard:

| Bucket | Created by | Public | Cap | Allowed MIME |
| --- | --- | --- | --- | --- |
| `portfolio-private` | `0005_storage.sql` | false | per migration | images |
| `deliverables-private` | `0005_storage.sql` | false | per migration | per migration |
| `verification-private` | `0005_storage.sql` | false | per migration | per migration |
| `exports-private` | `0010_privacy.sql:18` | false | 52,428,800 B | `application/json` |

```sql
select id, name, public, file_size_limit, allowed_mime_types
from storage.buckets order by name;
```

Expected: four rows, every `public` value `false`. Then prove direct reads fail as a signed-in member —
through the Data API with an `authenticated` token, and with a role-switched query that activates RLS:

```sql
begin;
set local role authenticated;
set local request.jwt.claims = '{"sub": "<a real verified uuid>"}';
select count(*) from storage.objects where bucket_id = 'portfolio-private';   -- expect 0
rollback;
```

`0 rows` means RLS filtered them; `permission denied for table objects` means the grant is absent. Either is a
pass — a non-zero count is a finding. The REST form is
`GET https://<ref>.supabase.co/storage/v1/object/list/portfolio-private` with a member's access token, and it
must return an authorization error, never a listing.

Also confirm no bucket policy or `storage.create_multipart_upload` grant lets a member list another member's
object, and that `supabase/functions/marketplace/media.ts` remains the only path that exchanges an object id
for a short-lived signed URL.

## 6. Administrator bootstrap

The first admin is promoted by SQL, after signing in through the real frontend so the auth trigger has
created the membership row (`0001_marketplace_core.sql:314` inserts into `marketplace_users` on every new
`auth.users` row).

```sql
select id, email, role, verification_status, invited_at is not null as invited
from public.marketplace_users order by created_at desc limit 10;

update public.marketplace_users
set role = 'admin', verification_status = 'approved', updated_at = now()
where id = '<the exact uuid from the select above>';
```

Rules, verified against the schema: `role` is the `marketplace_role` enum (`member`, `moderator`, `admin`);
`verification_status` is separate, so promotion alone does not make a profile discoverable. Use the UUID
returned by your own `select` — never guess or reuse one from a fixture. `SUPABASE_DB_URL` and the service-role
key are not needed for this step and must not be pasted into a shared terminal or a chat message.

## 7. Worker scheduling

Order matters: the scheduler function refuses until both Vault names and `pg_net` exist.

```sql
-- prerequisites, read-only. Note the Vault extension is registered as `supabase_vault`, not `vault`.
select extname, extversion from pg_catalog.pg_extension
 where extname in ('pg_cron','pg_net','supabase_vault') order by extname;
select to_regclass('cron.job'), to_regclass('net._http_response'), to_regclass('vault.decrypted_secrets');
-- what the worker's own guard reads, in one line:
select exists (select 1 from pg_catalog.pg_extension where extname = 'pg_net') as pg_net_installed,
       (select count(*) from vault.secrets
         where name in ('MARKETPLACE_WORKER_URL','MARKETPLACE_WORKER_SERVICE_KEY')) as worker_names_present;
```

Measured on the development project `vqftiupivwnqurdztxzi` on 2026-12-08 (`t14-sched-census-r7.log`, with the
extension-name detail in `t14-extnames-r2.log`; both read-only, and the census left `cron.job` at 0 rows —
`SCHED_CLEAN_EXIT=0` with `cron_job_rows=0`): `pg_cron 1.6.4` and `supabase_vault 0.3.2` are installed,
**`pg_net` is not installed** (`pg_available_extensions` lists it at `0.20.4`, so it is installable but
absent), `cron.job`, `cron.job_run_details`, `vault.secrets` and `vault.decrypted_secrets` all exist, the `net`
schema does not, and **both Vault names are absent (0 rows)**. `public.marketplace_schedule_worker()` exists
with `search_path = ''` and EXECUTE granted to `postgres` and `service_role` only. The hosted
`vault.create_secret` signature is
`create_secret(new_secret text, new_name text default null, new_description text default '', new_key_id uuid
default null)`, so the three-positional-argument calls in step 2 below are the supported form on this project.

1. Deploy the worker's own secrets — the operator enters values directly (names verified from
   `supabase/functions/marketplace-worker/index.ts:5-6`):

   ```bash
   printf 'SUPABASE_SERVICE_ROLE_KEY=<value the operator pastes>\n' > worker-secrets.env
   npx supabase secrets set --env-file worker-secrets.env --project-ref <production-ref>
   rm worker-secrets.env
   ```

   `secrets set --env-file` is the supported way to keep a value out of shell history; verified present in
   `supabase secrets set --help`. If you pass `NAME=VALUE` on the command line instead, the secret is in the
   history file. `SUPABASE_URL` is injected by the platform.

2. Store the two scheduler-only names. **CLI 2.122.1 has no `vault` subcommand** (`supabase vault --help`
   falls through to the generic description), so use the SQL editor as an authorized operator:

   ```sql
   select vault.create_secret('https://<production-ref>.supabase.co/functions/v1/marketplace-worker',
     'MARKETPLACE_WORKER_URL', 'worker url for pg_cron');
   select vault.create_secret('<the service-role value>', 'MARKETPLACE_WORKER_SERVICE_KEY',
     'worker bearer for pg_cron');
   ```

   `MARKETPLACE_WORKER_SERVICE_KEY` must equal the value the worker compares against
   `SUPABASE_SERVICE_ROLE_KEY`; a mismatch shows up as a cron row that succeeded at the HTTP layer while the
   worker replied `401`.

3. Create the schedule (once, as an authorized database operator):

   ```sql
   select public.marketplace_schedule_worker();
   ```

   Behaviour read from `0011_jobs_worker.sql:678-708`: it raises `worker_secrets_missing` when either Vault
   name is absent, `worker_transport_missing` when `pg_net` is not installed, unschedules an existing job
   named `marketplace-worker` before re-adding one, and schedules `'* * * * *'` (every minute) calling
   `net.http_post` with a 30-second timeout. Re-running it is the supported way to change the target URL or
   key, and must leave exactly one row.

4. Prove exactly one job and one successful response, without printing headers or bodies:

   ```sql
   select count(*) as worker_jobs from cron.job where jobname = 'marketplace-worker';   -- expect 1
   select count(*) as all_jobs, count(*) filter (where jobname = 'marketplace-worker') as worker_jobs
   from cron.job;                                                                        -- expect 1, 1
   select status, created from net._http_response order by created desc limit 5;          -- expect 200/201
   select content from net._http_response order by created desc limit 1;                  -- do NOT share output
   ```

   **Measured on the development project, and what is still unproven:** both guards fire in the documented
   order (`t14-sched-guard-r2.log`; each call ran inside a transaction that aborted at the raise, and the
   residue query afterwards returned `cron_job_rows=0`, `worker_job_rows=0`, `worker_vault_fixture_rows=0`):

   - with no Vault names present → `worker_secrets_missing`;
   - with the two Vault names created as throwaway fixtures in the same transaction → `worker_transport_missing`,
     because `pg_net` is not installed on this project.

   So the schedule cannot be armed on `vqftiupivwnqurdztxzi` at all: `pg_net` would have to be created there
   (a write, and `t14-extnames-r2.log` shows it available at `default_version 0.20.4` but not installed). What remains genuinely unproven anywhere is the
   success path — that two calls leave exactly one `cron.job` row and that the tick reaches the worker. The
   rolled-back double-call census (step B) is skipped precisely because its gate is missing (`SCHED_DETAIL=skipped:pg_net_extension_missing`,
   `t14-sched-census-r7.log:17`), and the `'* * * * *'` command text in `0011_jobs_worker.sql:696-705` has never
   been read back from a live `cron.job`. §7 step 4 is therefore a required, not optional, part of the first
   production arming. See §16.

## 8. Worker operation

Per-invocation behaviour, verified from `supabase/functions/marketplace-worker/index.ts`:

- `MAX_JOBS_PER_INVOCATION = 20` (`supabase/functions/marketplace-worker/index.ts:10`, loop at `:179`): one tick claims at most 20 jobs.
- Each claim carries its own `crypto.randomUUID()` lock token (`:180`); `claim_marketplace_job`,
  `complete_marketplace_job`, `defer_marketplace_job` and `fail_marketplace_job` all require it, so a stale
  worker cannot finish another worker's job.
- A claim finds nothing → the loop breaks (`:187`); the tick is cheap when idle.
- `retention_delete` jobs that are not yet due are deferred to the exact `deleteAfter` deadline and their
  attempt charge is reversed by `defer_marketplace_job` (`:194-198`, `0011_jobs_worker.sql:89-105`) — waiting
  does not consume retries.
- Any other failure calls `fail_marketplace_job`, which retries until `attempts >= 5` then sets status
  `failed` with backoff `min(300, 2^attempts)` seconds (`0011_jobs_worker.sql:113-114`).
- Stale running jobs become claimable again after 10 minutes (`0011_jobs_worker.sql:64`).
- Notification inserts go through `marketplace_worker_notification_insert(payload, dedupe_key)`
  (`0011_jobs_worker.sql:305`), so a replayed tick cannot duplicate a member's notification.
- After the loop it always runs `marketplace_expire_privacy_exports` (`:211`); a failure there returns
  `expiry_pass_failed` with the `processed` list.

Manual invocation, using variables the operator already exported into the shell (never inline the key):

```bash
curl --fail --silent --show-error -X POST "$MARKETPLACE_WORKER_URL" \
  -H "Authorization: Bearer $MARKETPLACE_WORKER_SERVICE_KEY" \
  -H "Content-Type: application/json" --data '{}'
```

There is **no public tick endpoint** and there must not be one: the only authentication on the worker is the
bearer comparison against the service-role key. Never paste that key into chat, shell history, a URL, or a
log. The response body lists job ids and outcomes — treat it as operational data, not something to screenshot
into a conversation.

One report caveat carried from the independent review: a per-job `status` of `lock_lost` (`supabase/functions/marketplace-worker/index.ts:206`) is
recorded whenever the *recovery* call itself throws, which includes a transient database error, not only a
handover to another worker. Do not read `lock_lost` as "someone else finished it"; confirm against
`public.jobs.last_error`, `status`, `attempts` and `audit_events` for that job id.

## 9. Monitoring and alerting

Queries (read-only; run on an operator connection, not through the API):

```sql
select status, count(*), min(available_at) filter (where status = 'pending') as oldest_pending
from public.jobs group by status;

select count(*) as stale_running from public.jobs
where status = 'running' and locked_at < now() - interval '10 minutes';

select id, type, attempts, last_error, locked_at
from public.jobs where status = 'failed' order by updated_at desc limit 20;

select created_at, delivered_at, (delivered_at is null) as undelivered
from public.notifications order by created_at desc limit 20;

select status, count(*) from public.privacy_exports
where status not in ('ready','deleted') group by status;

-- last successful worker run: pg_net keeps one response row per scheduled tick
select created, status, (status between 200 and 299) as ok
from net._http_response order by created desc limit 5;      -- never share content, it is the worker body
```

Alert the operator when, verified against the code paths above:

| Condition | Threshold | Why this number |
| --- | --- | --- |
| Oldest pending job age | > 5 minutes | ticks run every minute; 5 ticks of nothing processed means cron or the HTTP call is dead |
| A `running` job's lock age | > 10 minutes | `claim_marketplace_job` already reclaims it (`0011:64`), so an alert means reclaim is also failing |
| Alert threshold for the operator | > 15 minutes | leaves one reclaim cycle of headroom before a human pages |
| Any job with `status = 'failed'` | immediate | terminal after 5 attempts; work is stalled for a member |
| Last successful worker run | > 10 minutes | a minute-scheduled job that is 10 ticks quiet is not a transient |
| Export backlog (`privacy_exports` not `ready`/`deleted`) | > 7 days | `0010_privacy.sql` sets `expires_at = now() + 7 days` for ready exports |

Record in the operations log (owner fills, since it names people): who receives alerts, the channel, the
acknowledgement deadline, and the escalation path to the founder.

Key rotation: set the new value with `npx supabase secrets set --env-file …` **and** update Vault's
`MARKETPLACE_WORKER_SERVICE_KEY` in the same change, then `select public.marketplace_schedule_worker();` so
the schedule embeds the new bearer, then verify the next scheduled `net._http_response`. Rotating one without
the other produces a worker that passes manual curl and fails every cron tick.

## 10. Metrics

Analytics rows land in `public.analytics_events` (columns `id`, `actor_id`, `name`, `properties`,
`created_at`). The table is service-role only: `authenticated` and `anon` have no privilege and no policy, so
members cannot read their own or anyone's events. Emission is inside the transactional RPCs themselves, which
is why a replay of an idempotent mutation cannot add a second row.

Event names and where they are written:

| Event | Written by | Key properties |
| --- | --- | --- |
| `collaboration_completed` | `0008_agreements.sql:866` | `requestId` (anonymous: `actor_id` null) |
| `review_created` | `0009_trust.sql:358` | `requestId`, `rating` |
| `report_created` | `0009_trust.sql:401` | `subjectType`, `reason` |
| `block_created` | `0009_trust.sql:471` | `blockedUserId` |
| `brief_published` | `0012` (`marketplace_brief_create`) | mode + intact role array |
| `request_sent` | `0012` (`marketplace_request_create`) | `requestId` |
| `request_responded` | `0012` (`marketplace_request_transition`) | `requestId`, `decision` |
| `agreement_signed` | `0012` (`marketplace_agreement_sign`) | per party, per version |
| `submission_created` | `0012` (both `marketplace_submission_create` and `marketplace_submission_replace`) | `requestId`, `version` |
| `verification_approved` / `verification_rejected` | `0012` (`marketplace_verification_decide`) | `caseId` only |

Property hygiene is asserted by the suite (`tests/marketplace-metrics.test.mjs`): no message text, no
deliverable paths, no payment fields, no identity evidence, and no user ids inside verification events. Where a
mutation has free text worth keeping — the moderator's reason in `marketplace_verification_decide` — it goes to
the **audit** row and not to the event (`0012_metrics_emission.sql:755-760` writes `verification.approved` /
`.rejected` with `reason` into `audit_events`, then a separate insert whose only property is `caseId`). So an
event answers "how many, by whom, when" and the audit table answers "why"; a metrics query can never surface a
reason, and an operator hunting one should read §13 rather than widen the event payload.

Operator queries — run them yourself in the SQL editor; each names its own denominator:

```sql
-- north star: collaborations completed (both parties confirmed)
select count(*) filter (where name = 'collaboration_completed') as completed,
       count(*) filter (where name = 'brief_published') as briefs_published
from public.analytics_events;

-- seven-day response rate: denominator = requests sent >= 7 days ago
with sent as (
  select properties->>'requestId' as request_id, min(created_at) as sent_at
  from public.analytics_events where name = 'request_sent' group by 1),
responded as (
  select properties->>'requestId' as request_id, min(created_at) as responded_at
  from public.analytics_events where name = 'request_responded'
    and properties->>'decision' in ('accept','decline') group by 1)
select count(*) filter (where sent_at <= now() - interval '7 days') as denominator,
       count(*) filter (where sent_at <= now() - interval '7 days' and responded_at is not null
         and responded_at between sent_at and sent_at + interval '7 days') as numerator
from sent left join responded using (request_id);

-- time to first response: median and p90, never an average alone
with gaps as (
  select extract(epoch from (r.responded_at - s.sent_at)) / 86400.0 as days
  from (select properties->>'requestId' as id, min(created_at) as sent_at
        from public.analytics_events where name = 'request_sent' group by 1) s
  join (select properties->>'requestId' as id, min(created_at) as responded_at
        from public.analytics_events where name = 'request_responded' group by 1) r using (id))
select percentile_cont(0.5) within group (order by days) as median_days,
       percentile_cont(0.9) within group (order by days) as p90_days, count(*) as n
from gaps;

-- supply coverage: current verified public profiles, grouped
select r.label as role, p.city, count(distinct p.id) as profiles
from public.talent_profiles p
join public.profile_roles pr on pr.profile_id = p.id
join public.roles r on r.id = pr.role_id
join public.marketplace_users u on u.id = p.user_id
where p.visibility = 'public' and u.verification_status = 'approved'
  and u.suspended_at is null
group by 1, 2 order by 3 desc;

-- trust measures: decisions come from analytics, handling times from private audit
select name, count(*) from public.analytics_events
where name in ('verification_approved','verification_rejected','report_created','block_created')
group by 1;
select action, count(*), max(created_at) from public.audit_events
where action like '%resolve%' or action like '%suspend%' group by 1 order by 2 desc;
```

The proposed pilot targets — 70% seven-day response, 80% brief-to-signature, 80% submission-to-completion —
are **targets, not forecasts**. No baseline exists yet: as of 2026-12-08 the development project holds 4
analytics rows, all `report_created`, produced by test fixtures. Recalibrate only after real pilot data.
Phase 1 adds no public analytics dashboard and no third-party tracker.

## 11. Backups

A database dump does not contain Storage bytes, and a data-only dump does not contain roles, policies, or
function bodies. Both halves are required.

```bash
# A dump never lands inside the repository (stated below). Point this outside the checkout; the command
# refuses to run if the variable is unset rather than defaulting to a tracked path.
mkdir -p "${TAKEOK_BACKUP_DIR:?set TAKEOK_BACKUP_DIR to a directory outside the repository}"/$(date +%F)
B="${TAKEOK_BACKUP_DIR}/$(date +%F)"
npx supabase db dump --linked --file "$B/schema.sql"
npx supabase db dump --linked --role-only --file "$B/roles.sql"
npx supabase db dump --linked --data-only --use-copy --file "$B/data.sql"
```

`db dump --help` confirms `--data-only`, `--role-only`, `--use-copy`, `--schema`, `--exclude`, `--file`,
`--linked`, `--project-ref`. For a full restore, prefer the platform's own PITR/daily backup for the whole
cluster when the plan includes it; the dumps above are the portable, reviewable artifact.

After the dumps, verify the artifact actually contains the security posture — a silent `GRANT` loss is the
failure mode that matters:

```bash
grep -c "ALTER TABLE .* ENABLE ROW LEVEL SECURITY" backup/$(date +%F)/schema.sql
grep -c "CREATE POLICY" backup/$(date +%F)/schema.sql
grep -c "CREATE OR REPLACE FUNCTION public.marketplace_" backup/$(date +%F)/schema.sql
grep -c "SECURITY DEFINER" backup/$(date +%F)/schema.sql
```

Expect 33 / 16 / a function count matching the live catalog / every definer function paired with a `REVOKE`.
Measure the live catalog count rather than trusting the files, because several migrations replace an earlier
body of the same name — 73 `create or replace function public.marketplace_*` statements exist across
`0001`–`0012`, and the catalog will hold fewer:

```sql
select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname like 'marketplace\_%' escape '\';
```
Enumerate and download private objects per bucket, recording a manifest — the objects themselves belong in the
encrypted store, never in the repository:

```sql
select o.bucket_id, o.name, o.metadata->>'size' as bytes, o.created_at
from storage.objects o order by o.bucket_id, o.name;
```

```bash
npx supabase storage ls --linked --project-ref <ref> ss:///portfolio-private --recursive \
  > "backup/$(date +%F)/portfolio-private.listing.txt"      # repeat for the other three buckets
```

`storage ls --help` on the pinned CLI exposes `--recursive`, `--linked`, `--local`, `--project-ref`, and a
path form like `ss:///bucket/prefix` — there is **no `--all` and no JSON output flag for `ls`**, so build the
size/checksum manifest from `storage.objects` plus downloaded bytes, not from this listing alone.

Back up the four buckets' contents with checksums (`sha256sum` per file into the manifest), encrypt the whole
`backup/` directory before it leaves the machine, and confirm the retention period against the approved
Phase 0 policy. Never place a private object, a manifest with real paths, or a dump inside the repository or
a public bucket.

## 12. Restore rehearsal

Run against an isolated, non-production project. Record the date, operator, duration, and result before the
pilot opens; a rehearsal that was not written down did not happen.

1. Create or reset a throwaway project; never a project that holds real members.
2. `npx supabase db push --project-ref <throwaway>` for the schema migrations, or restore `schema.sql`
   through the SQL editor; then load `data.sql`; then apply `roles.sql` as a cluster-administrator step.
3. Upload the bucket fixtures back into all four private buckets and recompute every checksum against the
   manifest.
4. Run the posture queries from §3 — RLS on every table, 16 SELECT-only policies, no client write grants.
5. Verify the restored project with SQL and direct API calls, **not** by repointing the suites:
   `tests/marketplace-test-helpers.mjs:11-23` hard-codes the approved development URL and ref, so a
   `VITE_SUPABASE_URL` pointed at a throwaway project makes every hosted case **skip**, which reads as a pass
   in the summary. Run the §3 posture queries, the §5 storage probes, and manually:

   ```bash
   curl --silent --show-error -o /dev/null -w '%{http_code}\n' \
     "https://<throwaway>.supabase.co/functions/v1/marketplace?action=health"
   ```

6. Prove an outsider still cannot read media: with a freshly signed-in unverified account, list and fetch an
   object from each bucket; every attempt must fail, and a signed URL must not be obtainable for another
   member's object.
7. Delete the throwaway project (owner action) and note the time the restore took — that number is the
   recovery objective you will be measured against in an incident.

## 13. Retention and evidence

Phase 1 enforces the mechanisms; the **approved Phase 0 policy is the authority for the numbers**, and that
approval is not recorded as complete in this branch. Where a period is hard-coded it is listed so a policy
change is a deliberate, reviewable diff:

- Verification evidence: retention job `deleteAfter` scheduling in `0011_jobs_worker.sql:403-405` deletes the
  `verification-private` object 24 hours after the reset decision; the case row keeps the decision, not the
  media.
- Exports: `privacy_exports.expires_at = now() + 7 days` on completion (`0011_jobs_worker.sql:362`), expired
  rows swept by `marketplace_expire_privacy_exports` each tick, and the `exports-private` object deleted
  through a `storage_delete` job (`0010_privacy.sql:250-251`, `:542-543`).
- Deleted accounts: `deletion_requested_at` starts the hold, `deletion_completed_at` closes it; both gates
  appear in `marketplace_can_enter`, so a member in either state cannot enter or be discovered.
- Audit records: `public.audit_events` is append-only to the API (no client privilege, no policy) and carries
  `correlation_id` on every write path. Its retention is a Phase 0 policy number, not a Phase 1 default.
- Identity evidence: `MARKETPLACE_IDENTITY_EVIDENCE_ENABLED` stays `false`. **No real identity evidence may be
  collected before the Phase 0 policy is approved**, and flipping the flag is a separate reviewed change.
- Backups: inherit the approved retention period; the rehearsal in §12 must be repeated before each extension
  of the cohort.

## 14. Incidents

For any incident, first stop the exposure, then preserve evidence, then notify, then rotate:

1. **Media or export reachable by the wrong person.** Set the affected profile `visibility = 'suspended'`
   and/or the brief `status = 'closed'` to stop further discovery; delete the object and enqueue the
   `storage_delete` job; note the object path and the time in the incident log without pasting a signed URL.
2. **Unauthorized access or a suspected token leak.**
   `update public.marketplace_users set sessions_revoked_at = now() where id = '<uuid>';` — the claim is
   checked by the auth path, so issue a new session only after the user changed their password. Rotate the
   worker key (§9) if the service-role value is implicated, and treat `INVITATION_TOKEN_SECRET` and
   `MARKETPLACE_RATE_LIMIT_SALT` as separate rotations.
3. **Compromised admin account.** Demote (`role = 'member'`), revoke sessions, then audit
   `select action, actor_id, created_at from public.audit_events where actor_id = '<uuid>' order by id desc`
   and re-check every moderation decision they touched.
4. **Unsafe content published.** Remove it from discovery (`visibility`/`status` as above), open a
   `moderation_cases` row through the admin action, and record the takedown in `content_takedowns`; keep the
   original object for the legally retained period rather than deleting it first.
5. **Payment-scam report.** Do not adjudicate payments — the platform never holds funds. Close the brief
   (`status = 'closed'`), suspend both parties if warranted, preserve the request/agreement rows and
   `audit_events`, and escalate to the owner plus the legal/policy decision-maker. Paid flows must keep
   stating external settlement and no Takeok protection; that disclosure is part of the evidence.

For every incident: preserve `audit_events` and the exact `correlation_id`s before any repair SQL, and write
the timeline (detected by, detected at, first action, decision, notification sent, closure) outside the
repository.

## 15. Rollout

Order, with the stop rule after each step:

1. Local suite green: §2 commands, including the hosted suites pointed at the development project.
2. Staging build: apply `0001..0015`, deploy both Functions, complete §5 and §7 verification.
3. Independent review of the diff, then the Phase 1 release gate (§17) signed by the owner.
4. Production build: Netlify production workflow from the reviewed commit — not a manual
   `netlify deploy --prod` on a Git-connected site, which the next `main` push would silently overwrite.
   Function deployment needs current Deno dependency locks. §16-3 closed on 2026-12-10: the 17 `npm:`
   occurrences under `supabase/functions/` (2 distinct specifiers) now resolve through the committed
   `deno.json` and `deno.lock` instead of a floating bundle-time lookup.
5. Production smoke test with synthetic accounts and synthetic files, re-running the §17 gate lines the pilot
   depends on against the production project rather than the development one.
6. Open registration, verified publishing: any adult who attests may sign up, build a profile and record work
   samples. Nothing is transactable or discoverable until a moderator approves that member's identity and the
   profile has an approved work sample. `marketplace_users.invited_at` is retained purely as history for the
   earlier cohort — `0013_direct_registration.sql` removed it from every authorization predicate, and no policy,
   view or gating function reads it (measured by `t21-invite-audit.sql`: 2 remaining references, both
   bookkeeping in `marketplace_invitation_write` and `marketplace_account_deletion_finalize`).

**Stop the rollout immediately** on any authorization failure (a member reaching another member's row), any
adult-only or verified-publish bypass, any privacy leak (media, export, verification evidence, or an analytics
property), or any payment disclosure gap (paid flow implying Takeok settlement or protection). Stopping means:
close published briefs, suspend the affected profile, and hold the next cohort invitation until the defect is
fixed and re-verified.

## 16. Known gaps as of 2026-12-08

| # | Gap | Consequence |
| --- | --- | --- |
| 1 | The pgTAP **macros** in `supabase/tests/marketplace-rls.test.sql` never ran: `npm run db:test` needs a Docker daemon this machine does not have, and the hosted project has no `pgtap` extension | The **expectations** were checked on the development project instead — `t13-r6-rls-verify.cjs` parses them out of that file and diffs them against live catalog/probe output: `t13-r6e-rls.log` records `RLSVERIFY_EXIT=0`, 37 of 37 `is(n, …)` row-count probes matched plus an unasserted-probe guard, and the 9 catalog assertions re-checked by label (11 readable tables, 16 policy names, the function-privilege array, RLS on every table, anon-readable empty, 0 write policies, 0 non-permissive policies, 6 contexts); `RESIDUE_ROWS=0`. What remains unverified is only the harness plumbing — an unrun `ok`/`is`/`no_plan`/`finish` wrapper could still contain a typo that the first Docker run catches |
| 2 | The scheduler posture on the development project is now censused (`t14-sched-census-r7.log`: `pg_cron 1.6.4` yes, `supabase_vault 0.3.2` yes, `pg_net` **not installed** though `t14-extnames-r2.log` (`EXTNAMES_EXIT=0` at :9) reports an available `default_version` of `0.20.4`, `cron.job`/`vault.decrypted_secrets` present, no `net` schema, both Vault names 0 rows, `marketplace_schedule_worker()` EXECUTE = `postgres,service_role`), and both guards were proven by rolled-back calls (`t14-sched-guard-r2.log`: `worker_secrets_missing` then `worker_transport_missing`, residue `0/0/0`). What is **still** unproven is the success path | The pg_cron → worker path has never completed anywhere: census step B (two calls must leave exactly one `cron.job` row, and the stored command must be read back) is skipped precisely because its gate is missing — `SCHED_DETAIL=skipped:pg_net_extension_missing`. Arming on development would first need `create extension pg_net`, a write nobody has authorized. §7 step 4 is therefore mandatory at the first production arming, not a confirmation of something already shown |
| 3 | **closed 2026-12-10** — `deno.json` maps bare specifiers to exact versions and `deno.lock` pins the function graph (`@supabase/supabase-js` 2.120.0, zod 3.25.76); `deno check --frozen` leaves the lock byte-identical. Residual: the app's `^2.0.0` range resolves to 2.119.2 under `package-lock.json`, so app and Function bundle different patches of the same major | a redeploy of the same commit now bundles the same Function code; the app/Function patch skew is a Phase 2 tidy-up, not a deploy blocker |
| 4 | `supabase/config.toml:390-391` sets `verify_jwt = false` for `marketplace` and has **no** `[functions.marketplace-worker]` section, so the worker keeps the CLI default of verification **on** | This is the intended posture, not an omission, and it was measured: `t12-r4-jwtflip.log` deployed the worker twice — group A with an explicit `verify_jwt = true`, group B with the committed config (1 `[functions.*]` block) — and all four probes matched both times: no bearer → platform `401`, legacy anon JWT on `/health` → `200`, anon JWT on `POST` → the worker's own `401`, service key → `200 {"ok":true,"processed":[]}`. Two consequences for the operator. (a) Platform verification only checks the JWT signature, not the role, so the real authorization boundary is the literal comparison at `supabase/functions/marketplace-worker/index.ts:172`; the anon-JWT `200` on `/health` is the health route, not a grant. (b) Because verification is on, the bearer the scheduler sends from Vault must be a value the platform accepts as a JWT — a legacy `service_role` JWT passes, a rotated `sb_secret_*` key is rejected by the platform before `:172` ever runs, so the cron path fails with `401`s that look like a worker bug. Keep §7's `MARKETPLACE_WORKER_SERVICE_KEY` and the ambient `SUPABASE_SERVICE_ROLE_KEY` as the same legacy JWT value, and if the project ever rotates to the new key format, decide `verify_jwt` for the worker deliberately rather than inheriting it |
| 5 | Netlify site ID is not recorded in the repository | the deploy target cannot be re-derived from the checkout alone |
| 6 | No production Supabase project exists; no pull request is open; `main` still lacks the marketplace code | nothing is deployable until the owner authorizes push/PR/production separately |
| 7 | The Qoder host banner reports Node v24.22.1 while the shells that run these gates report v22.16.0 | Cosmetic to the build, not a gap in pinning: three places already fix the runtime — `package.json:6` (`"node": "^22.13.0 \|\| >=24.0.0"`), `scripts/check-node.mjs:4` (rejects 22.x below .13 and any 23.x), and `netlify.toml:10` (`NODE_VERSION = "22"`). Every gate log in this branch records the v22.16.0 side. If CI is ever added, set it to 22 so the lockfile and the prebuild check agree with Netlify |
| 8 | Supabase CLI v3.5.0 exists; this branch is pinned to 2.122.1 and every flag in §3–§5, §11 was verified against 2.122.1 `--help` output | re-run all `--help` inspections after any upgrade before using these commands |
| 9 | `package.json:24` carries `"test:marketplace:e2e": "playwright test"`, and `playwright.config.ts` plus `tests/marketplace-e2e.spec.ts` are in the tree | Accurate as of `55f4da5`, which shipped the browser round: the script now runs 16 serial cases against the **deployed** Edge Functions and returns `E2E_RC=0`. It sends no email — `tests/marketplace-e2e-helpers.ts:137-138` intercepts `/auth/v1/otp` and the code comes from `admin.generateLink` at `:150`. What is still open: one 390x844 viewport with no desktop project (`playwright.config.ts:26`), and axe at six points rather than every surface (§17) |
| 10 | The browser session is stored in `localStorage` (`marketplace/lib/supabase.ts:10-13`: `persistSession: true`, default storage, `storageKey: "takeok-marketplace-auth"`), so supabase-js writes the access **and** refresh token there | Deliberate, and it is the reason no refresh-token cookie or server session exists yet. The tradeoff: any script that runs on this origin can read both tokens, so an XSS is session-stealing rather than page-local. The round's own hardening keeps that surface narrow — no `dangerouslySetInnerHTML`, `innerHTML`, `insertAdjacentHTML`, `eval` or `new Function` anywhere under `marketplace/` or `src/`, and no user-controlled scheme reaches an `href` (§8, `task-13ui-review-r2-result.md` priority 3) — but a future dependency that injects markup turns this into a credential leak. The alternatives (httpOnly cookie session, or in-memory refresh with a per-visit sign-in) are a Phase 2 decision, not a bug fix in this branch |

## 17. Phase 1 release gate

Release only when every line is true. Status column is the state recorded in this branch as of 2026-12-10, after
the browser round `55f4da5`.

| Gate item | Evidence behind each status below |
| --- | --- |
| A verified adult can create a moderated profile and publish a brief | verified on both layers: the hosted suites for the RPCs, and browser cases 1 and 3 of `t6-e2e21.log` (`E2E_RC=0`, 14 passed, one runner header) for the screens |
| A second verified adult can be selected, request, message, sign, submit, and complete | verified on both layers: case 3 walks that whole path in the browser, case 4 adds amendment and two-sided cancellation, case 5 the dispute path |
| Barter and paid agreement flows work end to end | verified: case 3 (paid) and case 6 (barter, asserted to carry no paid fields and no credit language) |
| Paid UI states external settlement and no Takeok payment protection | verified: the brief detail surface shows the disclosure (`marketplace/pages/BriefDetail.tsx:12`, asserted on screen at `tests/marketplace-e2e.spec.ts:214`), the agreement form repeats it (`marketplace/components/AgreementForm.tsx:144`), and the server refuses a paid agreement that does not carry it (`supabase/migrations/0008_agreements.sql:199,:205`) |
| No critical authorization / privacy / adult-only / verified-publish defect open | verified on both layers: backend as before; the frontend round's review r1 findings are fixed and dispositioned (`task-13ui-review-r1-result.md`), and the independent re-review of `55f4da5` reported **CRITICAL=0 IMPORTANT=1 MINOR=5** (`task-13ui-review-r2-result.md`). Its byte-linkage and citation sweeps came back clean (150/150 tree hashes matched, no invented cite). The one Important — an accepted moderation decision announced as a failure when only the follow-up queue read failed — is fixed at `marketplace/pages/Admin.tsx:91-107`, proven red against the shipped bytes first (`t14c-red.log`: `DEPLOY_RC=0`, `REDGUARD4_refresh_RC=1`, `verify_restore drift=none`) and green as `tests/marketplace-e2e.spec.ts:841`; three of the five minors are fixed with it (§16-10 records the fourth, the `localStorage` tradeoff), and the two that describe an already-pushed commit message are corrected here rather than by rewriting history |
| Reporting, blocking, moderation, disputes, scheduled worker retry, alerting operational | worker **retry scheduled path unverified** (§16-2); alerting not yet configured |
| Deterministic discovery without AI | verified — no model call in the discovery path |
| Real JWT-claim RLS, idempotency, metrics, mobile, accessibility checks pass | RLS + idempotency + metrics verified on the hosted suite. Accessibility: axe (`wcag2a`/`wcag2aa`/`wcag22aa`, empty violation list) clean at six states — four inside the paid workflow (`tests/marketplace-e2e.spec.ts:310,:315,:328,:334`) and two in the admin console (`:623,:651`, the second with the statistics plate mounted); that is not every surface, and since 2026-12-10 that gap is measured rather than assumed: a WCAG 2.5.8 target-size floor case (`tests/marketplace-e2e.spec.ts:262`) fails the suite when any visible control at 390px measures under 24x24 CSS px. Mobile: all 17 cases run at 390x844 (`playwright.config.ts:26`), so the phone layout is what is proven — **desktop width has no check in this repository** |
| Legal, privacy, retention, evidence, operating policies approved for the pilot | **open** — Phase 0 approval not recorded |
| Full database + private Storage backup and a non-production restore rehearsal documented | **open** — §11/§12 not yet executed |
| Owner approved the production target and rollout cohort | **open** — no production project named |

The gate is **not** satisfied. Deployment, pull request, and the identity-evidence flag all remain separate
owner decisions beyond what this branch authorizes.
