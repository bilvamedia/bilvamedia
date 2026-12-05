import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { fetchWithGatewayRetry } from "./marketplace-test-helpers.mjs";

const approvedSupabaseUrl = "https://vqftiupivwnqurdztxzi.supabase.co";
const approvedFunctionsUrl = `${approvedSupabaseUrl}/functions/v1/marketplace`;
const projectRef = "vqftiupivwnqurdztxzi";
const base = process.env.MARKETPLACE_FUNCTIONS_URL ?? "http://127.0.0.1:54321/functions/v1/marketplace";
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? "http://127.0.0.1:54321";
const localHostnames = new Set(["localhost", "127.0.0.1", "[::1]"]);
const isLocal = localHostnames.has(new URL(supabaseUrl).hostname) && localHostnames.has(new URL(base).hostname);

if (!isLocal && (supabaseUrl !== approvedSupabaseUrl || base !== approvedFunctionsUrl)) {
  throw new Error("Refusing hosted calls: only the approved development project URLs are allowed");
}

const hostedTestsEnabled = !isLocal && supabaseUrl === approvedSupabaseUrl && base === approvedFunctionsUrl &&
  process.env.MARKETPLACE_HOSTED_DB_TESTS === "true";
const authOptions = { auth: { persistSession: false, autoRefreshToken: false } };
const service = hostedTestsEnabled && process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY, authOptions)
  : null;
const anonymous = hostedTestsEnabled && process.env.VITE_SUPABASE_ANON_KEY
  ? createClient(supabaseUrl, process.env.VITE_SUPABASE_ANON_KEY, authOptions)
  : null;
const supabaseCli = fileURLToPath(new URL("../node_modules/supabase/dist/supabase.js", import.meta.url));
const runId = randomUUID();
const syntheticPrefix = `task5a-invitations-${runId}-`;
const syntheticEmails = new Set();
const syntheticUserIds = new Set();
const correlationIds = new Set();
const rateLimitSubjects = new Set();
const protectedRateLimitSubjects = new Set();
const protectedRateLimitFixtureSubjects = new Set();
const pendingRateLimitRestorations = [];
let lastPublicAccessSnapshot = null;
let lastPublicAccessWindowStart = null;

function linkedQueryOutcome(sql) {
  assert.ok(
    hostedTestsEnabled && supabaseUrl === approvedSupabaseUrl && base === approvedFunctionsUrl,
    "Linked SQL requires exact approved hosted URLs and explicit opt-in",
  );
  const result = spawnSync(process.execPath, [
    supabaseCli, "db", "query", "--linked", "--project-ref", projectRef, "--output", "json", sql,
  ], { encoding: "utf8", env: process.env });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function linkedQuery(sql) {
  const result = linkedQueryOutcome(sql);
  assert.equal(result.status, 0, `Linked development SQL query failed: ${result.stderr}`);
  if (!result.stdout) return [];
  const parsed = JSON.parse(result.stdout);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function linkedQueryAsync(sql) {
  assert.ok(
    hostedTestsEnabled && supabaseUrl === approvedSupabaseUrl && base === approvedFunctionsUrl,
    "Linked SQL requires exact approved hosted URLs and explicit opt-in",
  );
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      supabaseCli, "db", "query", "--linked", "--project-ref", projectRef, "--output", "json", sql,
    ], { env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

async function api(action, { method = "GET", token, body, key, correlationId, origin } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (key) headers["Idempotency-Key"] = key;
  if (correlationId) headers["X-Correlation-ID"] = correlationId;
  if (origin) headers.Origin = origin;
  const response = await fetchWithGatewayRetry(`${base}?action=${action}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const responseCorrelationId = response.headers.get("x-correlation-id");
  if (responseCorrelationId) correlationIds.add(responseCorrelationId);
  return response;
}

async function json(response) {
  return response.json();
}

async function fixture(label, { role = "member", approved = true, adult = true, invited } = {}) {
  assert.ok(service && anonymous, "Hosted fixtures require service-role and anon clients");
  const email = `${syntheticPrefix}${label}@example.invalid`;
  const password = `Task5A!${randomBytes(24).toString("base64url")}`;
  syntheticEmails.add(email);
  const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
  assert.equal(created.error, null, "Synthetic Auth user creation failed");
  const userId = created.data.user.id;
  syntheticUserIds.add(userId);
  const shouldBeInvited = invited ?? ["moderator", "admin"].includes(role);
  const updated = await service.from("marketplace_users").update({
    role,
    verification_status: approved ? "approved" : "pending",
    adult_attested_at: adult ? new Date().toISOString() : null,
    invited_at: shouldBeInvited ? new Date().toISOString() : null,
  }).eq("id", userId);
  assert.equal(updated.error, null, "Synthetic membership setup failed");
  const client = createClient(supabaseUrl, process.env.VITE_SUPABASE_ANON_KEY, authOptions);
  const signedIn = await client.auth.signInWithPassword({ email, password });
  assert.equal(signedIn.error, null, "Synthetic sign-in failed");
  return { id: userId, email, token: signedIn.data.session.access_token, client };
}

async function requestAccessDirect({ email, role = "actor", city = "Hyderabad", requestKey = randomUUID() } = {}) {
  const correlationId = randomUUID();
  correlationIds.add(correlationId);
  const result = await service.rpc("marketplace_access_request", {
    p_actor: null,
    p_route: "marketplace_access_request",
    p_key: requestKey,
    p_request_hash: "0".repeat(64),
    p_payload: { requestKey, email, role, city },
    p_correlation_id: correlationId,
  });
  assert.equal(result.error, null, "Direct access-request fixture must commit transactionally");
  return result.data.body.accessRequest;
}

async function issueInvitationDirect(moderator, email, expiresInDays = 7) {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const correlationId = randomUUID();
  correlationIds.add(correlationId);
  const result = await service.rpc("marketplace_invitation_write", {
    p_actor: moderator.id,
    p_route: "marketplace_invitation_write",
    p_key: randomUUID(),
    p_request_hash: createHash("sha256").update(JSON.stringify({ action: "create", email, tokenHash, expiresInDays })).digest("hex"),
    p_payload: { action: "create", email, tokenHash, expiresInDays },
    p_correlation_id: correlationId,
  });
  assert.equal(result.error, null, "Direct invitation fixture must commit transactionally");
  return { token, invitation: result.data.body.invitation };
}

async function listSyntheticUsers(cleanupErrors) {
  const users = [];
  for (let page = 1; ; page += 1) {
    const { data, error } = await service.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) {
      cleanupErrors.push(`Auth listing page ${page} failed`);
      return [];
    }
    users.push(...data.users.filter((user) => user.email?.startsWith(syntheticPrefix)));
    if (data.users.length < 1000) return users;
  }
}

async function cleanup() {
  assert.ok(service, "Cleanup requires the service-role client");
  const cleanupErrors = [];
  const listedUsers = await listSyntheticUsers(cleanupErrors);
  for (const user of listedUsers) syntheticUserIds.add(user.id);
  const userIds = [...syntheticUserIds];
  const [tables] = linkedQuery(`
    select
      to_regclass('public.access_requests') is not null as has_access_requests,
      to_regclass('public.invitations') is not null as has_invitations;
  `);

  if (tables.has_access_requests) {
    const { error } = await service.from("access_requests").delete().like("email", `${syntheticPrefix}%`);
    if (error) cleanupErrors.push("Synthetic access-request cleanup failed");
  }
  if (tables.has_invitations) {
    const { error } = await service.from("invitations").delete().like("email", `${syntheticPrefix}%`);
    if (error) cleanupErrors.push("Synthetic invitation cleanup failed");
  }
  if (correlationIds.size) {
    const { error } = await service.from("audit_events").delete().in("correlation_id", [...correlationIds]);
    if (error) cleanupErrors.push("Synthetic audit cleanup failed");
  }
  if (userIds.length) {
    const subjectIds = userIds.map(String);
    const { error: auditError } = await service.from("audit_events").delete().in("subject_id", subjectIds);
    if (auditError) cleanupErrors.push("Synthetic subject audit cleanup failed");
    const { error: idempotencyError } = await service.from("idempotency_keys").delete().in("actor_id", userIds);
    if (idempotencyError) cleanupErrors.push("Synthetic idempotency cleanup failed");
    for (const userId of userIds) rateLimitSubjects.add(`user:${userId}`);
  }
  const disposableRateLimitSubjects = [...rateLimitSubjects]
    .filter((subject) => !protectedRateLimitSubjects.has(subject));
  if (disposableRateLimitSubjects.length) {
    const { error } = await service.from("rate_limits").delete().in("subject", disposableRateLimitSubjects);
    if (error) cleanupErrors.push("Synthetic rate-limit cleanup failed");
  }
  if (userIds.length) {
    // Auth's admin delete endpoint is rate-limited under this hosted fixture load.
    // Linked SQL provides deterministic cascade cleanup in the approved development project.
    linkedQuery(`delete from auth.users where id in (${userIds.map((id) => `'${id}'::uuid`).join(",")});`);
  }

  const remainingUsers = await listSyntheticUsers(cleanupErrors);
  assert.deepEqual(remainingUsers, [], "No synthetic Auth users may remain");
  if (tables.has_access_requests) {
    const { data, error } = await service.from("access_requests").select("id").like("email", `${syntheticPrefix}%`);
    if (error) cleanupErrors.push("Access-request residue verification failed");
    else assert.deepEqual(data, [], "No synthetic access requests may remain");
  }
  if (tables.has_invitations) {
    const { data, error } = await service.from("invitations").select("id").like("email", `${syntheticPrefix}%`);
    if (error) cleanupErrors.push("Invitation residue verification failed");
    else assert.deepEqual(data, [], "No synthetic invitations may remain");
  }
  if (userIds.length) {
    for (const [table, column, values] of [
      ["audit_events", "subject_id", userIds.map(String)],
      ["idempotency_keys", "actor_id", userIds],
    ]) {
      const { data, error } = await service.from(table).select(column).in(column, values);
      if (error) cleanupErrors.push(`${table} residue verification failed`);
      else assert.deepEqual(data, [], `No synthetic ${table} rows may remain`);
    }
    const [sessions] = linkedQuery(`select count(*)::int as count from auth.sessions where user_id in (${userIds.map((id) => `'${id}'::uuid`).join(",")});`);
    assert.equal(sessions.count, 0, "Synthetic Auth sessions must be removed");
  }
  if (correlationIds.size) {
    const { data, error } = await service.from("audit_events").select("id").in("correlation_id", [...correlationIds]);
    if (error) cleanupErrors.push("Audit correlation residue verification failed");
    else assert.deepEqual(data, [], "No synthetic audit correlations may remain");
  }
  if (disposableRateLimitSubjects.length) {
    const { data, error } = await service.from("rate_limits").select("subject").in("subject", disposableRateLimitSubjects);
    if (error) cleanupErrors.push("Rate-limit residue verification failed");
    else assert.deepEqual(data, [], "No synthetic rate-limit rows may remain");
  }
  for (const restoration of pendingRateLimitRestorations.splice(0)) {
    const cleared = await service.from("rate_limits").delete().eq("action", restoration.action)
      .eq("window_start", restoration.windowStart);
    if (cleared.error) cleanupErrors.push("Public access rate-limit window cleanup failed");
    if (restoration.rows.length) {
      const restored = await service.from("rate_limits").upsert(restoration.rows, {
        onConflict: "subject,action,window_start",
      });
      if (restored.error) cleanupErrors.push("Public access rate-limit restoration failed");
    }
    const current = await service.from("rate_limits").select("*").eq("action", restoration.action)
      .eq("window_start", restoration.windowStart).order("subject");
    if (current.error) cleanupErrors.push("Public access rate-limit restoration verification failed");
    else assert.deepEqual(current.data, restoration.rows, "The exact pre-test rate-limit window must be restored");
  }
  assert.deepEqual(cleanupErrors, [], "Synthetic cleanup must complete without errors");
}

function hostedCase(name, run, afterCleanup) {
  test(name, { skip: !hostedTestsEnabled }, async () => {
    try {
      await run();
    } finally {
      await cleanup();
      await afterCleanup?.();
    }
  });
}

hostedCase("public visitors can request pilot access and replay only the identical request", async () => {
  assert.ok(service, "Hosted fixtures require the service-role client");
  const windowStart = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString();
  const protectedSubject = `${syntheticPrefix}protected-rate-limit`;
  const seeded = await service.from("rate_limits").upsert({
    subject: protectedSubject, action: "access.request", window_start: windowStart, count: 1,
  }, { onConflict: "subject,action,window_start" });
  assert.equal(seeded.error, null, "Protected rate-limit fixture must be created");
  protectedRateLimitSubjects.add(protectedSubject);
  protectedRateLimitFixtureSubjects.add(protectedSubject);
  const snapshot = await service.from("rate_limits").select("*").eq("action", "access.request")
    .eq("window_start", windowStart).order("subject");
  assert.equal(snapshot.error, null, "Public access test rate-limit snapshot must be readable");
  for (const row of snapshot.data) protectedRateLimitSubjects.add(row.subject);
  lastPublicAccessSnapshot = snapshot.data;
  lastPublicAccessWindowStart = windowStart;
  pendingRateLimitRestorations.push({ action: "access.request", windowStart, rows: snapshot.data });
  const reset = await service.from("rate_limits").delete().eq("action", "access.request")
    .eq("window_start", windowStart).select("subject");
  assert.equal(reset.error, null, "Public access test rate-limit window must start clean");
  for (const row of reset.data) rateLimitSubjects.add(row.subject);
  const requestKey = randomUUID();
  const payload = { requestKey, email: `${syntheticPrefix}public@example.invalid`, role: "actor", city: "Hyderabad" };
  const first = await api("access.request", { method: "POST", body: payload });
  assert.equal(first.status, 201);
  const firstBody = await json(first);
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.accessRequest.status, "pending");
  assert.equal(firstBody.accessRequest.email, payload.email);
  assert.equal(firstBody.accessRequest.city, "Hyderabad");
  assert.equal("created_at" in firstBody.accessRequest, false);

  const replay = await api("access.request", { method: "POST", body: { ...payload, email: payload.email.toUpperCase() } });
  assert.equal(replay.status, 200);
  assert.equal((await json(replay)).accessRequest.id, firstBody.accessRequest.id);

  const conflict = await api("access.request", { method: "POST", body: { ...payload, city: "Mumbai" } });
  assert.equal(conflict.status, 409);
  assert.equal((await json(conflict)).error.code, "idempotency_conflict");
});

hostedCase("public access rate-limit fixtures restore the exact prior window without residue", async () => {
  assert.ok(service && lastPublicAccessSnapshot, "The public access case must capture its prior rate-limit window");
  const windowStart = lastPublicAccessWindowStart;
  const current = await service.from("rate_limits").select("*").eq("action", "access.request")
    .eq("window_start", windowStart).order("subject");
  assert.equal(current.error, null);
  assert.deepEqual(current.data, lastPublicAccessSnapshot, "Only the exact pre-test rate-limit rows may remain");
}, async () => {
  assert.ok(service && lastPublicAccessSnapshot, "The public access snapshot must remain available");
  try {
    const { data, error } = await service.from("rate_limits").select("*").eq("action", "access.request")
      .eq("window_start", lastPublicAccessWindowStart).order("subject");
    assert.equal(error, null);
    assert.deepEqual(data, lastPublicAccessSnapshot, "Final cleanup must preserve every restored pre-test rate-limit row");
  } finally {
    const removed = await service.from("rate_limits").delete().in("subject", [...protectedRateLimitFixtureSubjects]);
    assert.equal(removed.error, null, "The protected regression fixture must be removed after verification");
    const { data, error } = await service.from("rate_limits").select("subject").in("subject", [...protectedRateLimitFixtureSubjects]);
    assert.equal(error, null);
    assert.deepEqual(data, [], "No protected rate-limit fixture residue may remain");
  }
});

hostedCase("invitation status requires authentication", async () => {
  const response = await api("invitation.status");
  assert.equal(response.status, 401);
  assert.equal((await json(response)).error.code, "unauthorized");
});

hostedCase("access list requires a verified moderator", async () => {
  const member = await fixture("list-member", { invited: true });
  const response = await api("access.list", { token: member.token });
  assert.equal(response.status, 403);
  assert.equal((await json(response)).error.code, "forbidden");
});

hostedCase("invitation storage and all three RPCs are service-only with hardened ACLs", async () => {
  const [schema] = linkedQuery(`
    select
      (select count(*)::int from pg_catalog.pg_type t join pg_catalog.pg_namespace n on n.oid = t.typnamespace
        where n.nspname = 'public' and t.typtype = 'e' and t.typname in ('access_request_status','invitation_status')) as enums,
      (select count(*)::int from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname in ('access_requests','invitations') and c.relkind = 'r') as tables,
      (select count(*)::int from pg_catalog.pg_indexes
        where schemaname = 'public' and tablename = 'access_requests'
          and indexdef like '%(created_at DESC, id DESC)') as access_list_indexes,
      (select count(*)::int from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname in ('access_requests','invitations') and c.relrowsecurity) as rls_tables,
      (select count(*)::int from pg_catalog.pg_policies where schemaname = 'public' and tablename in ('access_requests','invitations')) as client_policies,
      (select count(*)::int from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('marketplace_access_request','marketplace_access_decide','marketplace_invitation_write')) as rpcs,
      (select count(*)::int from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('marketplace_access_request','marketplace_access_decide','marketplace_invitation_write')
          and p.prosecdef and p.proconfig @> array['search_path=public']) as safe_rpcs,
      (select count(*)::int
        from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        cross join lateral pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
        left join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and c.relname in ('access_requests','invitations')
          and (acl.grantee = 0 or r.rolname in ('anon','authenticated'))) as client_table_grants,
      (select count(*)::int
        from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        cross join lateral pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
        join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and c.relname in ('access_requests','invitations') and r.rolname = 'service_role') as service_table_grants,
      (select count(*)::int
        from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
        left join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and p.proname in ('marketplace_access_request','marketplace_access_decide','marketplace_invitation_write')
          and acl.privilege_type = 'EXECUTE' and (acl.grantee = 0 or r.rolname in ('anon','authenticated'))) as client_rpc_grants,
      (select count(*)::int
        from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
        join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and p.proname in ('marketplace_access_request','marketplace_access_decide','marketplace_invitation_write')
          and acl.privilege_type = 'EXECUTE' and r.rolname = 'service_role') as service_rpc_grants;
  `);
  assert.deepEqual(schema, {
    enums: 2,
    tables: 2,
    access_list_indexes: 1,
    rls_tables: 2,
    client_policies: 0,
    rpcs: 3,
    safe_rpcs: 3,
    client_table_grants: 0,
    service_table_grants: 16,
    client_rpc_grants: 0,
    service_rpc_grants: 3,
  });

  const member = await fixture("acl-member");
  for (const caller of [anonymous, member.client]) {
    for (const rpc of ["marketplace_access_request", "marketplace_access_decide", "marketplace_invitation_write"]) {
      const denied = await caller.rpc(rpc, {
        p_actor: member.id, p_route: rpc, p_key: randomUUID(), p_request_hash: "0".repeat(64),
        p_payload: {}, p_correlation_id: randomUUID(),
      });
      assert.equal(denied.error?.code, "42501", `${rpc} must reject client roles`);
    }
    for (const table of ["access_requests", "invitations"]) {
      const read = await caller.from(table).select("id").limit(1);
      assert.equal(read.error?.code, "42501", `${table} must reject client reads`);
      const insert = await caller.from(table).insert(table === "access_requests"
        ? { email: `${syntheticPrefix}denied@example.invalid`, role: "actor", city: "Denied", request_key: randomUUID() }
        : { email: `${syntheticPrefix}denied@example.invalid`, token_hash: "0".repeat(64), issued_by: member.id, expires_at: new Date(Date.now() + 60_000).toISOString() });
      assert.equal(insert.error?.code, "42501", `${table} must reject client inserts`);
    }
  }
});

hostedCase("SQL RPC workflows remain transactional without Edge Function secrets", async () => {
  const moderator = await fixture("rpc-moderator", { role: "moderator" });
  const member = await fixture("rpc-member", { approved: false, invited: false });
  const requestKey = randomUUID();
  const publicPayload = {
    requestKey,
    email: `${syntheticPrefix}rpc-public@example.invalid`,
    role: "actor",
    city: "Hyderabad",
  };
  const publicCorrelationId = randomUUID();
  correlationIds.add(publicCorrelationId);
  const publicArgs = {
    p_actor: null,
    p_route: "marketplace_access_request",
    p_key: requestKey,
    p_request_hash: "0".repeat(64),
    p_payload: publicPayload,
    p_correlation_id: publicCorrelationId,
  };
  const firstRequest = await service.rpc("marketplace_access_request", publicArgs);
  assert.equal(firstRequest.error, null, "Public access RPC must insert transactionally");
  assert.equal(firstRequest.data.status, 201);
  assert.equal(firstRequest.data.body.accessRequest.status, "pending");
  const replayRequest = await service.rpc("marketplace_access_request", publicArgs);
  assert.equal(replayRequest.error, null);
  assert.equal(replayRequest.data.status, 200);
  assert.equal(replayRequest.data.body.accessRequest.id, firstRequest.data.body.accessRequest.id);
  const conflictRequest = await service.rpc("marketplace_access_request", {
    ...publicArgs, p_payload: { ...publicPayload, city: "Mumbai" },
  });
  assert.equal(conflictRequest.error?.message, "idempotency_conflict: This request key was already used for a different request");

  const decisionCorrelationId = randomUUID();
  correlationIds.add(decisionCorrelationId);
  const decision = await service.rpc("marketplace_access_decide", {
    p_actor: moderator.id,
    p_route: "marketplace_access_decide",
    p_key: randomUUID(),
    p_request_hash: "1".repeat(64),
    p_payload: { accessRequestId: firstRequest.data.body.accessRequest.id, decision: "approved" },
    p_correlation_id: decisionCorrelationId,
  });
  assert.equal(decision.error, null, "Moderator access decision RPC must commit atomically");
  assert.equal(decision.data.body.status, "approved");

  const tokenHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  const createCorrelationId = randomUUID();
  correlationIds.add(createCorrelationId);
  const createArgs = {
    p_actor: moderator.id,
    p_route: "marketplace_invitation_write",
    p_key: randomUUID(),
    p_request_hash: "2".repeat(64),
    p_payload: { action: "create", email: member.email, tokenHash, expiresInDays: 7 },
    p_correlation_id: createCorrelationId,
  };
  const created = await service.rpc("marketplace_invitation_write", createArgs);
  assert.equal(created.error, null, "Invitation creation RPC must commit atomically");
  assert.equal(created.data.body.created, true);
  assert.equal(created.data.body.invitation.status, "issued");

  const acceptCorrelationId = randomUUID();
  correlationIds.add(acceptCorrelationId);
  const acceptArgs = {
    p_actor: member.id,
    p_route: "marketplace_invitation_write",
    p_key: randomUUID(),
    p_request_hash: "3".repeat(64),
    p_payload: { action: "accept", tokenHash },
    p_correlation_id: acceptCorrelationId,
  };
  const accepted = await service.rpc("marketplace_invitation_write", acceptArgs);
  assert.equal(accepted.error, null, "An active adult with matching email must be able to accept");
  assert.equal(accepted.data.body.invitedAt !== null, true);
  const acceptedReplay = await service.rpc("marketplace_invitation_write", acceptArgs);
  assert.equal(acceptedReplay.error, null);
  assert.deepEqual(acceptedReplay.data, accepted.data);
  const acceptedRow = await service.from("invitations").select("status,accepted_by,accepted_at").eq("id", created.data.body.invitation.id).single();
  assert.equal(acceptedRow.error, null);
  assert.equal(acceptedRow.data.status, "accepted");
  assert.equal(acceptedRow.data.accepted_by, member.id);
  assert.equal(acceptedRow.data.accepted_at !== null, true);

  const revokeTokenHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  const revokeCorrelationId = randomUUID();
  correlationIds.add(revokeCorrelationId);
  const revokeCreated = await service.rpc("marketplace_invitation_write", {
    ...createArgs,
    p_key: randomUUID(),
    p_request_hash: "4".repeat(64),
    p_payload: { action: "create", email: member.email, tokenHash: revokeTokenHash, expiresInDays: 7 },
    p_correlation_id: revokeCorrelationId,
  });
  assert.equal(revokeCreated.error, null);
  const revoked = await service.rpc("marketplace_invitation_write", {
    p_actor: moderator.id,
    p_route: "marketplace_invitation_write",
    p_key: randomUUID(),
    p_request_hash: "5".repeat(64),
    p_payload: { action: "revoke", invitationId: revokeCreated.data.body.invitation.id },
    p_correlation_id: revokeCorrelationId,
  });
  assert.equal(revoked.error, null, "A verified moderator must be able to revoke an issued invitation");
  assert.equal(revoked.data.body.status, "revoked");
});

hostedCase("moderator authorization is enforced for every administrative action while admins remain allowed", async () => {
  const member = await fixture("authorization-member", { invited: true });
  const pendingModerator = await fixture("authorization-pending-moderator", { role: "moderator", approved: false });
  const admin = await fixture("authorization-admin", { role: "admin" });
  const targetEmail = `${syntheticPrefix}authorization-target@example.invalid`;
  for (const [action, body] of [
    ["access.list", undefined],
    ["access.decide", { accessRequestId: randomUUID(), decision: "approved" }],
    ["invitation.create", { email: targetEmail }],
    ["invitation.revoke", { invitationId: randomUUID() }],
  ]) {
    const unauthenticated = await api(action, { method: body ? "POST" : "GET", body, key: body ? randomUUID() : undefined });
    assert.equal(unauthenticated.status, 401, `${action} must require authentication`);
    const forbidden = await api(action, { method: body ? "POST" : "GET", token: member.token, body, key: body ? randomUUID() : undefined });
    assert.equal(forbidden.status, 403, `${action} must reject ordinary members`);
    assert.equal((await json(forbidden)).error.code, "forbidden");
    const unverified = await api(action, { method: body ? "POST" : "GET", token: pendingModerator.token, body, key: body ? randomUUID() : undefined });
    assert.equal(unverified.status, 403, `${action} must reject unverified moderators`);
    assert.equal((await json(unverified)).error.code, "verification_required");
  }
  const created = await api("invitation.create", { method: "POST", token: admin.token, key: randomUUID(), body: { email: targetEmail } });
  assert.equal(created.status, 201, "Admins must be allowed to issue invitations");
  assert.equal((await api("access.list", { token: admin.token })).status, 200);
});

hostedCase("access list maps camelCase rows, paginates safely, and rejects invalid pagination", async () => {
  const moderator = await fixture("pagination-moderator", { role: "moderator" });
  const requestIds = [];
  for (let index = 0; index < 5; index += 1) {
    const row = await requestAccessDirect({
      email: `${syntheticPrefix}page-${index}@example.invalid`, city: `City ${index}`,
    });
    requestIds.push(row.id);
  }

  const seen = [];
  let cursor = 1;
  let page = 0;
  while (cursor !== null) {
    assert.ok(page < 200, "Pagination must terminate without requiring an empty global table");
    const response = await api(`access.list&limit=2&cursor=${cursor}`, { token: moderator.token });
    assert.equal(response.status, 200);
    const body = await json(response);
    assert.ok(body.accessRequests.length <= 2);
    let previous = null;
    for (const row of body.accessRequests) {
      assert.deepEqual(Object.keys(row).sort(), ["city", "createdAt", "email", "id", "reviewedAt", "reviewedBy", "role", "status"]);
      if (row.email.startsWith(syntheticPrefix)) assert.equal(row.status, "pending");
      if (previous) {
        assert.ok(
          Date.parse(previous.createdAt) > Date.parse(row.createdAt) ||
          (Date.parse(previous.createdAt) === Date.parse(row.createdAt) && previous.id > row.id),
          "Rows must use stable createdAt/id descending order",
        );
      }
      previous = row;
    }
    seen.push(...body.accessRequests.map((row) => row.id));
    assert.equal(body.nextCursor, body.accessRequests.length === 2 ? cursor + 1 : null);
    cursor = body.nextCursor;
    page += 1;
  }
  assert.equal(new Set(seen).size, seen.length, "Pagination must not repeat access requests");
  assert.deepEqual(new Set(requestIds).size, requestIds.length);
  for (const id of requestIds) assert.ok(seen.includes(id), `Synthetic access request ${id} must appear exactly once`);

  for (const [name, value] of [
    ["limit", "0"], ["limit", "51"], ["limit", "1.5"], ["limit", "abc"], ["limit", "-1"],
    ["cursor", "0"], ["cursor", "-1"], ["cursor", "1.5"], ["cursor", "1e2"], ["cursor", "abc"],
    ["cursor", "9007199254740992"], ["cursor", "9007199254740991"],
  ]) {
    const params = new URLSearchParams({ limit: "20", cursor: "1" });
    params.set(name, value);
    const response = await api(`access.list&${params}`, { token: moderator.token });
    assert.equal(response.status, 422, `${name}=${value} must be rejected`);
    const body = await json(response);
    assert.equal(body.error.code, "validation_failed");
    if (!/^-?[0-9]+$/.test(value)) {
      assert.equal(body.error.message.includes(value), false, `${name}=${value} must not be reflected`);
    }
  }
});

hostedCase("access decisions are idempotent, conflict on reuse, reject reasons, and audit only structured decisions", async () => {
  const moderator = await fixture("decision-moderator", { role: "moderator" });
  const requestIds = [];
  for (let index = 0; index < 2; index += 1) {
    const row = await requestAccessDirect({
      email: `${syntheticPrefix}decision-${index}@example.invalid`,
    });
    requestIds.push(row.id);
  }
  const key = randomUUID();
  const decision = { accessRequestId: requestIds[0], decision: "approved" };
  const first = await api("access.decide", { method: "POST", token: moderator.token, key, body: decision });
  assert.equal(first.status, 200);
  assert.deepEqual(await json(first), { ok: true, status: "approved" });
  const replay = await api("access.decide", { method: "POST", token: moderator.token, key, body: decision });
  assert.equal(replay.status, 200);
  assert.deepEqual(await json(replay), { ok: true, status: "approved" });
  const conflict = await api("access.decide", { method: "POST", token: moderator.token, key, body: { ...decision, decision: "rejected" } });
  assert.equal(conflict.status, 409);
  assert.equal((await json(conflict)).error.code, "idempotency_conflict");
  const alreadyReviewed = await api("access.decide", { method: "POST", token: moderator.token, key: randomUUID(), body: decision });
  assert.equal(alreadyReviewed.status, 409);
  assert.equal((await json(alreadyReviewed)).error.code, "version_conflict");

  const withReason = await api("access.decide", { method: "POST", token: moderator.token, key: randomUUID(), body: {
    accessRequestId: requestIds[1], decision: "rejected", reason: "Narrative private reason",
  } });
  assert.equal(withReason.status, 422);
  assert.equal((await json(withReason)).error.code, "validation_failed");
  const rejected = await api("access.decide", { method: "POST", token: moderator.token, key: randomUUID(), body: {
    accessRequestId: requestIds[1], decision: "rejected",
  } });
  assert.equal(rejected.status, 200);

  for (const [index, id] of requestIds.entries()) {
    const { data, error } = await service.from("audit_events").select("metadata").eq("action", "access.decide").eq("subject_type", "access_request").eq("subject_id", id);
    assert.equal(error, null);
    assert.deepEqual(data.map((row) => row.metadata), [{ decision: index === 0 ? "approved" : "rejected" }]);
    const { data: rows, error: rowError } = await service.from("access_requests").select("status,reviewed_by,reviewed_at").eq("id", id).single();
    assert.equal(rowError, null);
    assert.equal(rows.status, index === 0 ? "approved" : "rejected");
    assert.equal(rows.reviewed_by, moderator.id);
    assert.equal(typeof rows.reviewed_at, "string");
  }
});

hostedCase("invitation creation is idempotent and never stores or audits the raw token", async () => {
  const moderator = await fixture("create-moderator", { role: "moderator" });
  const targetEmail = `${syntheticPrefix}create-target@example.invalid`;
  const missingKey = await api("invitation.create", { method: "POST", token: moderator.token, body: { email: targetEmail } });
  assert.equal(missingKey.status, 422);
  assert.equal((await json(missingKey)).error.code, "idempotency_key_required");
  for (const expiresInDays of [0, 31, 1.5]) {
    const invalid = await api("invitation.create", { method: "POST", token: moderator.token, key: randomUUID(), body: { email: targetEmail, expiresInDays } });
    assert.equal(invalid.status, 422);
    assert.equal((await json(invalid)).error.code, "validation_failed");
  }

  const key = randomUUID();
  const body = { email: targetEmail.toUpperCase(), expiresInDays: 3 };
  const first = await api("invitation.create", { method: "POST", token: moderator.token, key, body });
  assert.equal(first.status, 201);
  const firstBody = await json(first);
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.created, true);
  assert.equal(firstBody.invitation.status, "issued");
  assert.deepEqual(Object.keys(firstBody.invitation).sort(), ["expiresAt", "id", "status"]);
  assert.ok(typeof firstBody.token === "string" && firstBody.token.length >= 32 && firstBody.token.length <= 128);
  const replay = await api("invitation.create", { method: "POST", token: moderator.token, key, body });
  assert.equal(replay.status, 201);
  const replayBody = await json(replay);
  assert.equal(replayBody.invitation.id, firstBody.invitation.id);
  assert.ok(replayBody.token === firstBody.token, "Idempotent creation must return the same raw token to its issuer");
  const conflict = await api("invitation.create", { method: "POST", token: moderator.token, key, body: { ...body, expiresInDays: 4 } });
  assert.equal(conflict.status, 409);
  assert.equal((await json(conflict)).error.code, "idempotency_conflict");

  const { data: invitations, error } = await service.from("invitations").select("*").eq("id", firstBody.invitation.id);
  assert.equal(error, null);
  assert.equal(invitations.length, 1);
  assert.equal(JSON.stringify(invitations[0]).includes(firstBody.token), false, "Raw invitation tokens must not be stored");
  const { data: audits, error: auditError } = await service.from("audit_events").select("metadata").eq("subject_type", "invitation").eq("subject_id", firstBody.invitation.id);
  assert.equal(auditError, null);
  assert.equal(audits.length, 1);
  assert.equal(JSON.stringify(audits[0].metadata).includes(firstBody.token), false, "Raw invitation tokens must not be audited");
  assert.deepEqual(audits[0].metadata, { expiresInDays: 3 });
  const { data: cached, error: cacheError } = await service.from("idempotency_keys").select("response_json").eq("actor_id", moderator.id).eq("route", "marketplace_invitation_write").eq("key", key).single();
  assert.equal(cacheError, null);
  assert.equal(cached.response_json.body.tokenHash, createHash("sha256").update(firstBody.token).digest("hex"), "Cached metadata must bind replays to the issued token");
  assert.equal(JSON.stringify(cached.response_json).includes(firstBody.token), false, "Raw invitation tokens must not enter idempotency storage");
});

hostedCase("an active adult can accept a matching invitation and server-owned invited_at is preserved", async () => {
  const moderator = await fixture("accept-moderator", { role: "moderator" });
  const member = await fixture("accept-member", { approved: false });
  const issued = await api("invitation.create", { method: "POST", token: moderator.token, key: randomUUID(), body: { email: member.email } });
  assert.equal(issued.status, 201);
  const { token, invitation } = await json(issued);
  const before = await api("invitation.status", { token: member.token });
  assert.equal(before.status, 200);
  assert.deepEqual(await json(before), { ok: true, invited: false, invitation: {
    id: invitation.id, status: "issued", expiresAt: invitation.expiresAt, acceptedAt: null,
  } });

  const clientOwnedTimestamp = await api("invitation.accept", { method: "POST", token: member.token, key: randomUUID(), body: {
    token, invitedAt: "2000-01-01T00:00:00.000Z",
  } });
  assert.equal(clientOwnedTimestamp.status, 422);
  const key = randomUUID();
  const accepted = await api("invitation.accept", { method: "POST", token: member.token, key, body: { token } });
  assert.equal(accepted.status, 200);
  const acceptedBody = await json(accepted);
  assert.equal(acceptedBody.ok, true);
  assert.equal(typeof acceptedBody.invitedAt, "string");
  assert.notEqual(acceptedBody.invitedAt, "2000-01-01T00:00:00.000Z");
  const replay = await api("invitation.accept", { method: "POST", token: member.token, key, body: { token } });
  assert.equal(replay.status, 200);
  assert.equal((await json(replay)).invitedAt, acceptedBody.invitedAt);
  const reused = await api("invitation.accept", { method: "POST", token: member.token, key: randomUUID(), body: { token } });
  assert.equal(reused.status, 409);
  assert.equal((await json(reused)).error.code, "invalid_transition");

  const session = await api("session", { token: member.token });
  assert.equal(session.status, 200);
  assert.equal((await json(session)).user.invitedAt, acceptedBody.invitedAt);
  const status = await api("invitation.status", { token: member.token });
  assert.deepEqual(await json(status), { ok: true, invited: true, invitation: {
    id: invitation.id, status: "accepted", expiresAt: invitation.expiresAt, acceptedAt: acceptedBody.invitedAt,
  } });

  const second = await api("invitation.create", { method: "POST", token: moderator.token, key: randomUUID(), body: { email: member.email } });
  const secondToken = (await json(second)).token;
  assert.equal((await api("invitation.accept", { method: "POST", token: member.token, key: randomUUID(), body: { token: secondToken } })).status, 200);
  const { data: membership, error } = await service.from("marketplace_users").select("invited_at").eq("id", member.id).single();
  assert.equal(error, null);
  assert.equal(membership.invited_at, acceptedBody.invitedAt, "A later invitation must not replace the first server-owned invitation timestamp");
});

hostedCase("invitation acceptance rejects email mismatch and missing adult attestation without consuming the invitation", async () => {
  const moderator = await fixture("mismatch-moderator", { role: "moderator" });
  const intended = await fixture("mismatch-intended");
  const other = await fixture("mismatch-other");
  const { token, invitation } = await issueInvitationDirect(moderator, intended.email);
  const mismatch = await api("invitation.accept", { method: "POST", token: other.token, key: randomUUID(), body: { token } });
  assert.equal(mismatch.status, 403);
  assert.equal((await json(mismatch)).error.code, "forbidden");

  const removedAttestation = await service.from("marketplace_users").update({ adult_attested_at: null }).eq("id", intended.id);
  assert.equal(removedAttestation.error, null);
  const unattested = await api("invitation.accept", { method: "POST", token: intended.token, key: randomUUID(), body: { token } });
  assert.equal(unattested.status, 403);
  assert.equal((await json(unattested)).error.code, "verification_required");
  const directPayload = { action: "accept", tokenHash: createHash("sha256").update(token).digest("hex") };
  const direct = await service.rpc("marketplace_invitation_write", {
    p_actor: intended.id, p_route: "marketplace_invitation_write", p_key: randomUUID(),
    p_request_hash: createHash("sha256").update(JSON.stringify(directPayload)).digest("hex"),
    p_payload: directPayload, p_correlation_id: randomUUID(),
  });
  assert.match(direct.error?.message ?? "", /^verification_required:/, "SQL must independently enforce adult attestation");

  const restored = await service.from("marketplace_users").update({ adult_attested_at: new Date().toISOString() }).eq("id", intended.id);
  assert.equal(restored.error, null);
  const accepted = await api("invitation.accept", { method: "POST", token: intended.token, key: randomUUID(), body: { token } });
  assert.equal(accepted.status, 200);
  const { data, error } = await service.from("invitations").select("status,accepted_by").eq("id", invitation.id).single();
  assert.equal(error, null);
  assert.equal(data.status, "accepted");
  assert.equal(data.accepted_by, intended.id);
});

hostedCase("expired invitations are safely derived on read and cannot be accepted", async () => {
  const moderator = await fixture("expiry-moderator", { role: "moderator" });
  const member = await fixture("expiry-member");
  const { token, invitation } = await issueInvitationDirect(moderator, member.email, 1);
  const expired = await service.from("invitations").update({ expires_at: new Date(Date.now() - 60_000).toISOString() }).eq("id", invitation.id);
  assert.equal(expired.error, null);
  const status = await api("invitation.status", { token: member.token });
  assert.equal(status.status, 200);
  const statusBody = await json(status);
  assert.equal(statusBody.invitation.status, "expired");
  assert.equal(statusBody.invited, false);
  assert.deepEqual(Object.keys(statusBody.invitation).sort(), ["acceptedAt", "expiresAt", "id", "status"]);
  const accepted = await api("invitation.accept", { method: "POST", token: member.token, key: randomUUID(), body: { token } });
  assert.equal(accepted.status, 409);
  assert.equal((await json(accepted)).error.code, "invalid_transition");
  const { data, error } = await service.from("marketplace_users").select("invited_at").eq("id", member.id).single();
  assert.equal(error, null);
  assert.equal(data.invited_at, null);
});

hostedCase("invitation expiry is evaluated after waiting for the invitation row lock", async () => {
  const moderator = await fixture("lock-expiry-moderator", { role: "moderator" });
  const member = await fixture("lock-expiry-member");
  const { token } = await issueInvitationDirect(moderator, member.email);
  const { data: invitation, error } = await service.from("invitations").select("id").eq("token_hash", createHash("sha256").update(token).digest("hex")).single();
  assert.equal(error, null);
  const lockNamespace = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  const lockId = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  const lockCompletion = linkedQueryAsync(`
    begin;
    select id from public.invitations where id = '${invitation.id}'::uuid for update;
    update public.invitations set expires_at = clock_timestamp() + interval '30 seconds' where id = '${invitation.id}'::uuid;
    select pg_advisory_xact_lock(${lockNamespace}, ${lockId});
    do $wait_for_acceptance$
    declare
      v_deadline timestamptz := clock_timestamp() + interval '18 seconds';
      v_waiting boolean;
    begin
      loop
        select exists (
          select 1 from pg_stat_activity blocked
          where blocked.wait_event_type = 'Lock'
            and blocked.wait_event = 'transactionid'
            and pg_backend_pid() = any(pg_blocking_pids(blocked.pid))
        ) into v_waiting;
        exit when v_waiting;
        if clock_timestamp() >= v_deadline then
          raise exception 'Acceptance never blocked on the invitation row lock';
        end if;
        perform pg_sleep(0.1);
      end loop;
      update public.invitations set expires_at = clock_timestamp() - interval '1 second' where id = '${invitation.id}'::uuid;
    end
    $wait_for_acceptance$;
    commit;
  `);
  try {
    const deadline = Date.now() + 30_000;
    let locked = false;
    while (Date.now() < deadline) {
      const [activity] = linkedQuery(`select exists (
        select 1 from pg_catalog.pg_locks
        where locktype = 'advisory' and granted and objsubid = 2
          and classid = ${lockNamespace}::oid and objid = ${lockId}::oid
      ) as locked;`);
      if (activity.locked) { locked = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(locked, true, "The expiry regression must hold the invitation lock before acceptance starts");
    const response = await api("invitation.accept", { method: "POST", token: member.token, key: randomUUID(), body: { token } });
    assert.equal(response.status, 409, "An invitation that expires while acceptance waits for its row lock must be rejected");
    assert.equal((await json(response)).error.code, "invalid_transition");
    const { data: membership, error: membershipError } = await service.from("marketplace_users").select("invited_at").eq("id", member.id).single();
    assert.equal(membershipError, null);
    assert.equal(membership.invited_at, null);
  } finally {
    const outcome = await lockCompletion;
    assert.equal(outcome.status, 0, `Expiry lock fixture failed: ${outcome.stderr}`);
  }
});

hostedCase("invitation revocation is moderator-only, idempotent, reason-free, and blocks later acceptance", async () => {
  const moderator = await fixture("revoke-moderator", { role: "moderator" });
  const member = await fixture("revoke-member", { invited: true });
  const { token, invitation } = await issueInvitationDirect(moderator, member.email);
  const memberRevoke = await api("invitation.revoke", { method: "POST", token: member.token, key: randomUUID(), body: { invitationId: invitation.id } });
  assert.equal(memberRevoke.status, 403);
  assert.equal((await json(memberRevoke)).error.code, "forbidden");
  const withReason = await api("invitation.revoke", { method: "POST", token: moderator.token, key: randomUUID(), body: {
    invitationId: invitation.id, reason: "Narrative private reason",
  } });
  assert.equal(withReason.status, 422);
  assert.equal((await json(withReason)).error.code, "validation_failed");

  const key = randomUUID();
  const revoked = await api("invitation.revoke", { method: "POST", token: moderator.token, key, body: { invitationId: invitation.id } });
  assert.equal(revoked.status, 200);
  assert.deepEqual(await json(revoked), { ok: true, status: "revoked" });
  const replay = await api("invitation.revoke", { method: "POST", token: moderator.token, key, body: { invitationId: invitation.id } });
  assert.equal(replay.status, 200);
  assert.deepEqual(await json(replay), { ok: true, status: "revoked" });
  const repeated = await api("invitation.revoke", { method: "POST", token: moderator.token, key: randomUUID(), body: { invitationId: invitation.id } });
  assert.equal(repeated.status, 409);
  assert.equal((await json(repeated)).error.code, "invalid_transition");
  const accepted = await api("invitation.accept", { method: "POST", token: member.token, key: randomUUID(), body: { token } });
  assert.equal(accepted.status, 409);
  assert.equal((await json(accepted)).error.code, "invalid_transition");
  const status = await api("invitation.status", { token: member.token });
  assert.equal((await json(status)).invitation.status, "revoked");
  const { data, error } = await service.from("audit_events").select("metadata").eq("subject_type", "invitation").eq("subject_id", invitation.id).eq("action", "invitation.revoke");
  assert.equal(error, null);
  assert.deepEqual(data.map((row) => row.metadata), [{}]);
});

hostedCase("deleting reviewers, issuers, and accepted users preserves durable invitation history", async () => {
  const reviewer = await fixture("delete-reviewer", { role: "moderator" });
  const issuer = await fixture("delete-issuer", { role: "admin" });
  const member = await fixture("delete-member", { approved: false });
  const access = await requestAccessDirect({ email: `${syntheticPrefix}delete-access@example.invalid` });
  const decided = await api("access.decide", { method: "POST", token: reviewer.token, key: randomUUID(), body: {
    accessRequestId: access.id, decision: "approved",
  } });
  assert.equal(decided.status, 200);
  const { token, invitation } = await issueInvitationDirect(issuer, member.email);
  const accepted = await api("invitation.accept", { method: "POST", token: member.token, key: randomUUID(), body: { token } });
  assert.equal(accepted.status, 200);

  const reviewerDeletion = linkedQueryOutcome(`delete from auth.users where id = '${reviewer.id}'::uuid;`);
  assert.equal(reviewerDeletion.status, 0, `Reviewer deletion must not violate reviewed-row constraints: ${reviewerDeletion.stderr}`);
  const { data: reviewed, error: reviewedError } = await service.from("access_requests").select("status,reviewed_by,reviewed_at").eq("id", access.id).single();
  assert.equal(reviewedError, null);
  assert.equal(reviewed.status, "approved");
  assert.equal(reviewed.reviewed_by, null);
  assert.equal(typeof reviewed.reviewed_at, "string");

  const issuerDeletion = linkedQueryOutcome(`delete from auth.users where id = '${issuer.id}'::uuid;`);
  assert.equal(issuerDeletion.status, 0, `Issuer deletion must not be blocked by invitation history: ${issuerDeletion.stderr}`);
  const { data: afterIssuer, error: issuerError } = await service.from("invitations").select("issued_by").eq("id", invitation.id).single();
  assert.equal(issuerError, null);
  assert.equal(afterIssuer.issued_by, null);

  const memberDeletion = linkedQueryOutcome(`delete from auth.users where id = '${member.id}'::uuid;`);
  assert.equal(memberDeletion.status, 0, `Accepted-user deletion must not violate accepted-row constraints: ${memberDeletion.stderr}`);
  const { data: afterMember, error: memberError } = await service.from("invitations").select("status,accepted_by,accepted_at").eq("id", invitation.id).single();
  assert.equal(memberError, null);
  assert.equal(afterMember.status, "accepted");
  assert.equal(afterMember.accepted_by, null);
  assert.equal(typeof afterMember.accepted_at, "string");
});

hostedCase("authenticated invitation actions fail closed for revoked sessions and unavailable memberships", async () => {
  const moderator = await fixture("session-moderator", { role: "moderator" });
  const member = await fixture("session-member");
  const { token } = await issueInvitationDirect(moderator, member.email);
  const claims = JSON.parse(Buffer.from(member.token.split(".")[1], "base64url").toString());
  const [session] = linkedQuery(`select created_at from auth.sessions where id = '${claims.session_id}'::uuid and user_id = '${member.id}'::uuid;`);
  assert.ok(session?.created_at);

  const revokedAt = new Date(Date.now() + 60_000).toISOString();
  assert.equal((await service.from("marketplace_users").update({ sessions_revoked_at: revokedAt }).eq("id", member.id)).error, null);
  for (const action of ["session", "invitation.status", "invitation.accept"]) {
    const response = await api(action, { method: action === "invitation.accept" ? "POST" : "GET", token: member.token, key: action === "invitation.accept" ? randomUUID() : undefined, body: action === "invitation.accept" ? { token } : undefined });
    assert.equal(response.status, 401, `${action} must reject revoked sessions`);
    assert.equal((await json(response)).error.code, "session_revoked");
  }
  assert.equal((await service.from("marketplace_users").update({ sessions_revoked_at: null, suspended_at: new Date().toISOString() }).eq("id", member.id)).error, null);
  const suspended = await api("invitation.accept", { method: "POST", token: member.token, key: randomUUID(), body: { token } });
  assert.equal(suspended.status, 403);
  assert.equal((await json(suspended)).error.code, "account_suspended");
  assert.equal((await service.from("marketplace_users").update({ suspended_at: null, deletion_requested_at: new Date().toISOString() }).eq("id", member.id)).error, null);
  const closing = await api("invitation.status", { token: member.token });
  assert.equal(closing.status, 403);
  assert.equal((await json(closing)).error.code, "account_unavailable");
  assert.equal((await service.from("marketplace_users").update({ deletion_requested_at: null }).eq("id", member.id)).error, null);
  assert.equal((await service.from("marketplace_users").delete().eq("id", member.id)).error, null);
  const missing = await api("invitation.accept", { method: "POST", token: member.token, key: randomUUID(), body: { token } });
  assert.equal(missing.status, 403);
  assert.equal((await json(missing)).error.code, "membership_missing");
});

hostedCase("public access validation and response conventions reject malformed input without reflection", async () => {
  const correlationId = randomUUID();
  const response = await api("access.request", { method: "POST", correlationId, origin: "http://127.0.0.1:5173", body: {
    requestKey: "not-a-uuid", email: `${syntheticPrefix}invalid@example.invalid`, role: " ", city: "",
  } });
  assert.equal(response.status, 422);
  assert.equal(response.headers.get("x-correlation-id"), correlationId);
  assert.equal(response.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await json(response);
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "validation_failed");
  assert.equal(body.correlationId, correlationId);
  assert.doesNotMatch(JSON.stringify(body), /not-a-uuid|example\.invalid/);
});

test("invitation status propagates database errors instead of reporting false success", () => {
  const denoCli = fileURLToPath(new URL("../node_modules/deno/bin.cjs", import.meta.url));
  const result = spawnSync(process.execPath, [denoCli, "eval", `
    import assert from "node:assert/strict";
    import { invitationStatusForActor } from "./supabase/functions/marketplace/invitations.ts";
    import { MarketplaceError } from "./marketplace/domain/errors.ts";
    const actor = { id: "11111111-1111-4111-8111-111111111111", email: "synthetic@example.invalid" };
    const request = new Request("http://localhost");
    const order = () => ({ order, limit: () => ({
      maybeSingle: async () => ({ data: null, error: { message: "private database details" } }),
    }) });
    const db = { from: () => ({ select: () => ({ eq: () => ({ order }) }) }) };
    await assert.rejects(
      invitationStatusForActor(actor, db, request),
      (error) => error instanceof MarketplaceError && error.status === 500 && error.code === "database_error" &&
        !error.message.includes("private database details"),
    );
  `], {
    encoding: "utf8",
    env: {
      ...process.env,
      SUPABASE_URL: "http://127.0.0.1:54321",
      VITE_SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_ANON_KEY: "synthetic-anon-key",
      VITE_SUPABASE_ANON_KEY: "synthetic-anon-key",
      SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
    },
  });
  assert.equal(result.status, 0, `Invitation status error-path check failed: ${result.stderr}\n${result.stdout}`);
});

test("invitation status uses equality filters for actor-controlled values", () => {
  const denoCli = fileURLToPath(new URL("../node_modules/deno/bin.cjs", import.meta.url));
  const result = spawnSync(process.execPath, [denoCli, "eval", `
    import assert from "node:assert/strict";
    import { invitationStatusForActor } from "./supabase/functions/marketplace/invitations.ts";
    const actor = { id: "11111111-1111-4111-8111-111111111111", email: "Member@Example.invalid", invitedAt: null };
    const request = new Request("http://localhost");
    const calls = [];
    const query = {
      eq(column, value) { calls.push([column, value]); return this; },
      order() { return this; },
      limit() { return this; },
      maybeSingle: async () => ({ data: null, error: null }),
    };
    const db = { from: () => ({ select: () => query }) };
    const response = await invitationStatusForActor(actor, db, request);
    assert.equal(response.status, 200);
    assert.deepEqual(calls, [["accepted_by", actor.id], ["email", "member@example.invalid"]]);
  `], {
    encoding: "utf8",
    env: {
      ...process.env,
      SUPABASE_URL: "http://127.0.0.1:54321",
      VITE_SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_ANON_KEY: "synthetic-anon-key",
      VITE_SUPABASE_ANON_KEY: "synthetic-anon-key",
      SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
    },
  });
  assert.equal(result.status, 0, `Invitation status filter check failed: ${result.stderr}\n${result.stdout}`);
});

test("invitation creation fails closed when rotated secrets cannot reproduce the cached token", () => {
  const denoCli = fileURLToPath(new URL("../node_modules/deno/bin.cjs", import.meta.url));
  const result = spawnSync(process.execPath, [denoCli, "eval", `
    import assert from "node:assert/strict";
    import { invitationCreateResponse } from "./supabase/functions/marketplace/invitations.ts";
    import { MarketplaceError } from "./marketplace/domain/errors.ts";
    const originalHash = "a".repeat(64);
    const rotatedHash = "b".repeat(64);
    const cached = { status: 201, body: { ok: true, created: true, tokenHash: originalHash, invitation: { id: "invite-1", status: "issued", expiresAt: "2026-12-01T00:00:00.000Z" } } };
    assert.deepEqual(invitationCreateResponse(cached, "issued-token", originalHash), {
      ok: true, created: true, invitation: cached.body.invitation, token: "issued-token",
    });
    assert.throws(
      () => invitationCreateResponse(cached, "rotated-token", rotatedHash),
      (error) => error instanceof MarketplaceError && error.status === 409 && error.code === "idempotency_conflict" &&
        !error.message.includes("issued-token") && !error.message.includes("rotated-token"),
    );
  `], {
    encoding: "utf8",
    env: {
      ...process.env,
      SUPABASE_URL: "http://127.0.0.1:54321",
      VITE_SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_ANON_KEY: "synthetic-anon-key",
      VITE_SUPABASE_ANON_KEY: "synthetic-anon-key",
      SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
    },
  });
  assert.equal(result.status, 0, `Invitation rotation replay check failed: ${result.stderr}\n${result.stdout}`);
});

test("hosted invitation tests skip without explicit opt-in", () => {
  const result = spawnSync(process.execPath, [
    "--test", "--test-name-pattern=public visitors|invitation status requires|access list requires|invitation storage",
    fileURLToPath(new URL("./marketplace-invitations.test.mjs", import.meta.url)),
  ], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      VITE_SUPABASE_URL: approvedSupabaseUrl,
      MARKETPLACE_FUNCTIONS_URL: approvedFunctionsUrl,
      MARKETPLACE_HOSTED_DB_TESTS: "false",
      SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
      VITE_SUPABASE_ANON_KEY: "synthetic-anon-key",
    },
  });
  assert.equal(result.status, 0, `No-opt-in isolation failed: ${result.stderr}\n${result.stdout}`);
  assert.doesNotMatch(result.stdout, /not ok|Refusing hosted/);
  assert.match(result.stdout, /# SKIP/);
});
