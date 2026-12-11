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
const syntheticPrefix = `task6-profiles-${runId}-`;
const syntheticEmails = new Set();
const syntheticUserIds = new Set();
const syntheticRoleIds = new Set();
const syntheticSkillIds = new Set();
const correlationIds = new Set();
const rateLimitSubjects = new Set();
const uuidList = (values) => [...values].map((value) => `'${value}'::uuid`).join(",");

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

async function api(action, { method = "GET", token, body, key, correlationId } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (key) headers["Idempotency-Key"] = key;
  if (correlationId) headers["X-Correlation-ID"] = correlationId;
  const response = await fetchWithGatewayRetry(`${base}?action=${action}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const responseCorrelationId = response.headers.get("x-correlation-id");
  if (responseCorrelationId) correlationIds.add(responseCorrelationId);
  return response;
}

async function payload(response) {
  return response.json();
}

async function expectError(response, status, code) {
  assert.equal(response.status, status, `Expected HTTP ${status}, received ${response.status}`);
  const body = await payload(response);
  assert.equal(body.ok, false);
  assert.equal(body.error.code, code);
  return body;
}

async function fixture(label, { approved = true, adult = true, invited = true } = {}) {
  assert.ok(service && anonymous, "Hosted fixtures require service-role and anon clients");
  const email = `${syntheticPrefix}${label}@example.invalid`;
  const password = `Task6!${randomBytes(24).toString("base64url")}`;
  syntheticEmails.add(email);
  const created = await service.auth.admin.createUser({ email, password, email_confirm: true });
  assert.equal(created.error, null, "Synthetic Auth user creation failed");
  const id = created.data.user.id;
  syntheticUserIds.add(id);
  const updated = await service.from("marketplace_users").update({
    verification_status: approved ? "approved" : "pending",
    adult_attested_at: adult ? new Date().toISOString() : null,
    invited_at: invited ? new Date().toISOString() : null,
  }).eq("id", id);
  assert.equal(updated.error, null, "Synthetic membership setup failed");
  const client = createClient(supabaseUrl, process.env.VITE_SUPABASE_ANON_KEY, authOptions);
  const signedIn = await client.auth.signInWithPassword({ email, password });
  assert.equal(signedIn.error, null, "Synthetic sign-in failed");
  return { id, email, token: signedIn.data.session.access_token, client };
}

function profileInput(label, overrides = {}) {
  return {
    slug: `task6-${runId.replaceAll("-", "").slice(0, 12)}-${label}`,
    headline: "Synthetic screen actor",
    bio: "Controlled profile data for hosted Task 6 verification.",
    city: "Hyderabad",
    languages: ["Telugu", "English"],
    collaborationModes: ["skill_exchange", "barter"],
    availability: "Weekends",
    availabilityStatus: "limited",
    roleIds: ["actor"],
    skillIds: ["actor-screen"],
    ...overrides,
  };
}

async function saveProfile(actor, label, overrides = {}, key = randomUUID()) {
  const response = await api("profile.upsert", { method: "POST", token: actor.token, key, body: profileInput(label, overrides) });
  if (response.status !== 200) throw new Error(`Profile save failed: ${await response.text()}`);
  return payload(response);
}

function rpcArgs(actorId, rpc, body, { key = randomUUID(), hash, correlationId = randomUUID() } = {}) {
  correlationIds.add(correlationId);
  return {
    p_actor: actorId,
    p_route: rpc,
    p_key: key,
    p_request_hash: hash ?? createHash("sha256").update(JSON.stringify(body)).digest("hex"),
    p_payload: body,
    p_correlation_id: correlationId,
  };
}

async function directRpc(rpc, actorId, body, options) {
  const result = await service.rpc(rpc, rpcArgs(actorId, rpc, body, options));
  return result;
}

async function insertPortfolio(profileId, moderationStatus = "approved", suffix = randomUUID()) {
  const result = await service.from("portfolio_items").insert({
    profile_id: profileId,
    kind: "link",
    external_url: `https://example.invalid/${suffix}`,
    title: "Synthetic work sample",
    rights_declared_at: new Date().toISOString(),
    moderation_status: moderationStatus,
  }).select("id").single();
  assert.equal(result.error, null, `Synthetic ${moderationStatus} portfolio insert failed`);
  return result.data.id;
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
      to_regclass('public.talent_profiles') is not null as has_profiles,
      to_regclass('public.profile_roles') is not null as has_profile_roles,
      to_regclass('public.profile_skills') is not null as has_profile_skills,
      to_regclass('public.verification_cases') is not null as has_verification,
      to_regclass('public.portfolio_items') is not null as has_portfolio,
      to_regclass('public.jobs') is not null as has_jobs;
  `);
  const profileIds = [];
  if (tables.has_profiles && userIds.length) {
    const { data, error } = await service.from("talent_profiles").select("id").in("user_id", userIds);
    if (error) cleanupErrors.push("Synthetic profile discovery failed");
    else profileIds.push(...data.map((row) => row.id));
  }

  if (correlationIds.size) {
    const { error } = await service.from("audit_events").delete().in("correlation_id", [...correlationIds]);
    if (error) cleanupErrors.push("Synthetic audit cleanup failed");
  }
  if (userIds.length) {
    const { error } = await service.from("idempotency_keys").delete().in("actor_id", userIds);
    if (error) cleanupErrors.push("Synthetic idempotency cleanup failed");
    for (const userId of userIds) rateLimitSubjects.add(`user:${userId}`);
  }
  if (rateLimitSubjects.size) {
    const { error } = await service.from("rate_limits").delete().in("subject", [...rateLimitSubjects]);
    if (error) cleanupErrors.push("Synthetic rate-limit cleanup failed");
  }
  if (syntheticSkillIds.size) {
    const { error } = await service.from("skills").delete().in("id", [...syntheticSkillIds]);
    if (error) cleanupErrors.push("Synthetic skill cleanup failed");
  }
  if (syntheticRoleIds.size) {
    const { error } = await service.from("roles").delete().in("id", [...syntheticRoleIds]);
    if (error) cleanupErrors.push("Synthetic role cleanup failed");
  }
  if (userIds.length) {
    const deletion = linkedQueryOutcome(`delete from auth.users where id in (${uuidList(userIds)});`);
    if (deletion.status !== 0) cleanupErrors.push(`Synthetic Auth deletion failed: ${deletion.stderr}`);
  }

  const remainingUsers = await listSyntheticUsers(cleanupErrors);
  assert.deepEqual(remainingUsers, [], "No synthetic Auth users may remain");
  if (userIds.length) {
    const [sessions] = linkedQuery(`select count(*)::int as count from auth.sessions where user_id in (${uuidList(userIds)});`);
    assert.equal(sessions.count, 0, "Synthetic Auth sessions must be removed");
    for (const [table, column, values] of [
      ["marketplace_users", "id", userIds],
      ["idempotency_keys", "actor_id", userIds],
    ]) {
      const { data, error } = await service.from(table).select(column).in(column, values);
      if (error) cleanupErrors.push(`${table} residue verification failed`);
      else assert.deepEqual(data, [], `No synthetic ${table} rows may remain`);
    }
    if (tables.has_profiles) {
      const { data, error } = await service.from("talent_profiles").select("id").in("user_id", userIds);
      if (error) cleanupErrors.push("Profile residue verification failed");
      else assert.deepEqual(data, [], "No synthetic profiles may remain");
    }
    if (profileIds.length && tables.has_profile_roles) {
      const { data, error } = await service.from("profile_roles").select("profile_id").in("profile_id", profileIds);
      if (error) cleanupErrors.push("Profile-role residue verification failed");
      else assert.deepEqual(data, [], "No synthetic profile roles may remain");
    }
    if (profileIds.length && tables.has_profile_skills) {
      const { data, error } = await service.from("profile_skills").select("profile_id").in("profile_id", profileIds);
      if (error) cleanupErrors.push("Profile-skill residue verification failed");
      else assert.deepEqual(data, [], "No synthetic profile skills may remain");
    }
    if (tables.has_verification) {
      const { data, error } = await service.from("verification_cases").select("id").in("user_id", userIds);
      if (error) cleanupErrors.push("Verification residue verification failed");
      else assert.deepEqual(data, [], "No synthetic verification cases may remain");
    }
    if (profileIds.length && tables.has_portfolio) {
      const { data, error } = await service.from("portfolio_items").select("id").in("profile_id", profileIds);
      if (error) cleanupErrors.push("Portfolio residue verification failed");
      else assert.deepEqual(data, [], "No synthetic portfolio rows may remain");
    }
    if (tables.has_jobs) {
      const { data, error } = await service.from("jobs").select("payload");
      if (error) cleanupErrors.push("Job residue verification failed");
      else assert.equal(data.some((row) => userIds.some((id) => JSON.stringify(row.payload).includes(id))), false, "No synthetic jobs may remain");
    }
  }
  if (correlationIds.size) {
    const { data, error } = await service.from("audit_events").select("id").in("correlation_id", [...correlationIds]);
    if (error) cleanupErrors.push("Audit residue verification failed");
    else assert.deepEqual(data, [], "No synthetic audit correlations may remain");
  }
  if (rateLimitSubjects.size) {
    const { data, error } = await service.from("rate_limits").select("subject").in("subject", [...rateLimitSubjects]);
    if (error) cleanupErrors.push("Rate-limit residue verification failed");
    else assert.deepEqual(data, [], "No synthetic rate-limit rows may remain");
  }
  for (const [table, values] of [["skills", syntheticSkillIds], ["roles", syntheticRoleIds]]) {
    if (!values.size) continue;
    const { data, error } = await service.from(table).select("id").in("id", [...values]);
    if (error) cleanupErrors.push(`${table} fixture residue verification failed`);
    else assert.deepEqual(data, [], `No synthetic ${table} fixtures may remain`);
  }
  assert.deepEqual(cleanupErrors, [], "Synthetic cleanup must complete without errors");
}

function hostedCase(name, run) {
  test(name, { skip: !hostedTestsEnabled }, async () => {
    try {
      await run();
    } finally {
      await cleanup();
    }
  });
}

test("profile input schema is strict and collaboration modes are bounded and unique", () => {
  const denoCli = fileURLToPath(new URL("../node_modules/deno/bin.cjs", import.meta.url));
  const result = spawnSync(process.execPath, [denoCli, "eval", `
    import assert from "node:assert/strict";
    import { profileInputSchema } from "./marketplace/schemas.ts";
    const valid = {
      slug: "task6-schema", headline: "Synthetic actor", bio: "Controlled schema test data.",
      city: "Hyderabad", languages: ["Telugu"], collaborationModes: ["barter"],
      availability: "Weekends", availabilityStatus: "limited", roleIds: ["actor"], skillIds: ["actor-screen"],
    };
    assert.equal(profileInputSchema.safeParse(valid).success, true);
    for (const input of [
      { ...valid, unexpected: true },
      { ...valid, collaborationModes: [] },
      { ...valid, collaborationModes: ["barter", "barter"] },
      { ...valid, collaborationModes: ["barter", "paid", "skill_exchange", "barter"] },
      { ...valid, languages: [] },
      { ...valid, roleIds: [] },
      { ...valid, skillIds: [] },
    ]) assert.equal(profileInputSchema.safeParse(input).success, false);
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
  assert.equal(result.status, 0, `Profile schema check failed: ${result.stderr}\n${result.stdout}`);
});

hostedCase("taxonomy.list gates on attestation and returns stable active taxonomy", async () => {
  const pending = await fixture("taxonomy-pending", { approved: false });
  const invitationFree = await fixture("taxonomy-invitation-free", { invited: false });
  const unattested = await fixture("taxonomy-unattested", { adult: false });
  await expectError(await api("taxonomy.list"), 401, "unauthorized");
  // Task 21: the pilot invitation no longer gates a read, so an attested member who was never invited sees
  // the same taxonomy as anyone else. Only the missing adult attestation still closes the read.
  const invitationFreeTaxonomy = await api("taxonomy.list", { token: invitationFree.token });
  assert.equal(invitationFreeTaxonomy.status, 200, await invitationFreeTaxonomy.clone().text());
  await expectError(await api("taxonomy.list", { token: unattested.token }), 403, "attestation_required");

  const inactiveRoleId = `${syntheticPrefix}inactive-role`.slice(0, 80);
  const inactiveSkillId = `${syntheticPrefix}inactive-skill`.slice(0, 80);
  syntheticRoleIds.add(inactiveRoleId);
  syntheticSkillIds.add(inactiveSkillId);
  assert.equal((await service.from("roles").insert({ id: inactiveRoleId, label: "Inactive synthetic role", description: "Task 6 fixture", active: false })).error, null);
  assert.equal((await service.from("skills").insert({ id: inactiveSkillId, role_id: "actor", label: "Inactive synthetic skill", active: false })).error, null);

  const response = await api("taxonomy.list", { token: pending.token });
  assert.equal(response.status, 200);
  const body = await payload(response);
  assert.equal(body.ok, true);
  assert.ok(body.roles.some((role) => role.id === "actor"));
  assert.ok(body.skills.some((skill) => skill.id === "actor-screen" && skill.roleId === "actor"));
  assert.equal(body.roles.some((role) => role.id === inactiveRoleId), false);
  assert.equal(body.skills.some((skill) => skill.id === inactiveSkillId), false);
  assert.deepEqual(body.roles, [...body.roles].sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id)));
  assert.deepEqual(body.skills, [...body.skills].sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id)));
  assert.deepEqual(Object.keys(body.roles[0]).sort(), ["description", "id", "label"]);
  assert.deepEqual(Object.keys(body.skills[0]).sort(), ["id", "label", "roleId"]);
});

hostedCase("a pending attested adult can create and edit one private profile with persisted taxonomy", async () => {
  const actor = await fixture("pending-save", { approved: false, invited: false });
  assert.deepEqual(await payload(await api("profile.me", { token: actor.token })), { ok: true, profile: null });
  const first = await saveProfile(actor, "pending-save");
  assert.equal(first.profile.userId, actor.id);
  assert.equal(first.profile.visibility, "private");
  assert.equal(first.profile.availability, "Weekends");
  assert.equal(first.profile.availabilityStatus, "limited");
  assert.deepEqual(first.profile.roles, ["actor"]);
  assert.deepEqual(first.profile.skills, ["actor-screen"]);
  const ownerRead = await api(`profile.get&profile_id=${first.profile.id}`, { token: actor.token });
  assert.equal(ownerRead.status, 200, "Pending identity owners must still read their own profile");
  assert.equal((await payload(ownerRead)).profile.id, first.profile.id);

  const second = await saveProfile(actor, "pending-save", {
    headline: "Updated synthetic actor",
    availability: "Weekday evenings",
    availabilityStatus: "unavailable",
    roleIds: ["writer"],
    skillIds: ["writer-screenplay"],
  });
  assert.equal(second.profile.id, first.profile.id);
  assert.equal(second.profile.availabilityStatus, "unavailable");
  assert.deepEqual(second.profile.roles, ["writer"]);
  assert.deepEqual(second.profile.skills, ["writer-screenplay"]);
  const own = await payload(await api("profile.me", { token: actor.token }));
  assert.deepEqual(own.profile, second.profile);
  const { data: profiles, error } = await service.from("talent_profiles").select("id,visibility").eq("user_id", actor.id);
  assert.equal(error, null);
  assert.deepEqual(profiles, [{ id: first.profile.id, visibility: "private" }]);
  const { data: audits, error: auditError } = await service.from("audit_events").select("action,subject_id").eq("actor_id", actor.id).eq("action", "profile.upsert").order("id");
  assert.equal(auditError, null);
  assert.deepEqual(audits.map((row) => row.subject_id), [first.profile.id, first.profile.id]);
});

hostedCase("profile.upsert rejects duplicate collaboration modes, malformed arrays, and unknown fields", async () => {
  const actor = await fixture("strict-http", { approved: false });
  const valid = profileInput("strict-http");
  const invalid = [
    { ...valid, collaborationModes: ["barter", "barter"] },
    { ...valid, collaborationModes: ["barter", "paid", "skill_exchange", "barter"] },
    { ...valid, collaborationModes: "barter" },
    { ...valid, languages: [] },
    { ...valid, languages: [" "] },
    { ...valid, roleIds: [] },
    { ...valid, skillIds: [] },
    { ...valid, availabilityStatus: "sometimes" },
    { ...valid, visibility: "public" },
  ];
  for (const body of invalid) {
    await expectError(await api("profile.upsert", { method: "POST", token: actor.token, key: randomUUID(), body }), 422, "validation_failed");
  }
  assert.deepEqual(await payload(await api("profile.me", { token: actor.token })), { ok: true, profile: null });
});

hostedCase("profile.upsert rejects invalid, inactive, duplicate, and role-mismatched taxonomy", async () => {
  const actor = await fixture("taxonomy-validation", { approved: false });
  const inactiveRoleId = `${syntheticPrefix}inactive-role`.slice(0, 80);
  const inactiveSkillId = `${syntheticPrefix}inactive-skill`.slice(0, 80);
  syntheticRoleIds.add(inactiveRoleId);
  syntheticSkillIds.add(inactiveSkillId);
  assert.equal((await service.from("roles").insert({ id: inactiveRoleId, label: "Inactive role", description: "Task 6 fixture", active: false })).error, null);
  assert.equal((await service.from("skills").insert({ id: inactiveSkillId, role_id: inactiveRoleId, label: "Inactive skill", active: false })).error, null);
  const valid = profileInput("taxonomy-validation");
  for (const overrides of [
    { roleIds: ["missing-role"] },
    { skillIds: ["missing-skill"] },
    { roleIds: ["writer"], skillIds: ["actor-screen"] },
    { roleIds: [inactiveRoleId], skillIds: [inactiveSkillId] },
  ]) {
    await expectError(await api("profile.upsert", { method: "POST", token: actor.token, key: randomUUID(), body: { ...valid, ...overrides } }), 422, "invalid_submission");
  }
  for (const overrides of [
    { roleIds: ["actor", "actor"] },
    { skillIds: ["actor-screen", "actor-screen"] },
  ]) {
    await expectError(await api("profile.upsert", { method: "POST", token: actor.token, key: randomUUID(), body: { ...valid, ...overrides } }), 422, "validation_failed");
  }
  assert.deepEqual(await payload(await api("profile.me", { token: actor.token })), { ok: true, profile: null });
});

hostedCase("slug conflicts are explicit and do not alter the existing profile", async () => {
  const first = await fixture("slug-first");
  const second = await fixture("slug-second");
  const input = profileInput("slug-shared");
  const saved = await saveProfile(first, "slug-shared", {}, randomUUID());
  const conflict = await api("profile.upsert", { method: "POST", token: second.token, key: randomUUID(), body: input });
  await expectError(conflict, 409, "slug_taken");
  const own = await payload(await api("profile.me", { token: first.token }));
  assert.equal(own.profile.id, saved.profile.id);
  assert.equal(own.profile.headline, input.headline);
  assert.deepEqual(await payload(await api("profile.me", { token: second.token })), { ok: true, profile: null });
});

hostedCase("profile saves replay identical payloads and conflict on changed payloads without duplicate associations", async () => {
  const actor = await fixture("upsert-idempotency");
  const key = randomUUID();
  const input = profileInput("upsert-idempotency");
  const first = await api("profile.upsert", { method: "POST", token: actor.token, key, body: input });
  assert.equal(first.status, 200);
  const firstBody = await payload(first);
  const replay = await api("profile.upsert", { method: "POST", token: actor.token, key, body: input });
  assert.equal(replay.status, 200);
  assert.deepEqual(await payload(replay), firstBody);
  await expectError(await api("profile.upsert", { method: "POST", token: actor.token, key, body: { ...input, headline: "Changed" } }), 409, "idempotency_conflict");
  const { data: roles, error: roleError } = await service.from("profile_roles").select("role_id").eq("profile_id", firstBody.profile.id);
  const { data: skills, error: skillError } = await service.from("profile_skills").select("skill_id").eq("profile_id", firstBody.profile.id);
  assert.equal(roleError, null);
  assert.equal(skillError, null);
  assert.deepEqual(roles, [{ role_id: "actor" }]);
  assert.deepEqual(skills, [{ skill_id: "actor-screen" }]);
  const { data: audits, error: auditError } = await service.from("audit_events").select("id").eq("actor_id", actor.id).eq("action", "profile.upsert");
  assert.equal(auditError, null);
  assert.equal(audits.length, 1);
});

hostedCase("editing a public profile returns it to private for other viewers", async () => {
  const owner = await fixture("unpublish-owner");
  const viewer = await fixture("unpublish-viewer");
  const saved = await saveProfile(owner, "unpublish-owner");
  await insertPortfolio(saved.profile.id);
  const published = await api("profile.publish", { method: "POST", token: owner.token, key: randomUUID(), body: { profileId: saved.profile.id } });
  assert.equal(published.status, 200);
  assert.equal((await api(`profile.get&profile_id=${saved.profile.id}`, { token: viewer.token })).status, 200);
  const edited = await saveProfile(owner, "unpublish-owner", { headline: "Edited after publication" });
  assert.equal(edited.profile.visibility, "private");
  await expectError(await api(`profile.get&profile_id=${saved.profile.id}`, { token: viewer.token }), 404, "profile_not_found");
  assert.equal((await api(`profile.get&profile_id=${saved.profile.id}`, { token: owner.token })).status, 200);
});

hostedCase("profile.get allows owners and verified viewers of public profiles but hides private and pending viewers", async () => {
  const owner = await fixture("read-owner");
  const verified = await fixture("read-verified");
  const pending = await fixture("read-pending", { approved: false });
  const invitationFree = await fixture("read-invitation-free", { invited: false });
  const saved = await saveProfile(owner, "read-public");
  await insertPortfolio(saved.profile.id);
  assert.equal((await api("profile.publish", { method: "POST", token: owner.token, key: randomUUID(), body: { profileId: saved.profile.id } })).status, 200);
  const publicRead = await api(`profile.get&profile_id=${saved.profile.id}`, { token: verified.token });
  assert.equal(publicRead.status, 200);
  assert.deepEqual((await payload(publicRead)).profile.roles, ["actor"]);
  await expectError(await api(`profile.get&profile_id=${saved.profile.id}`, { token: pending.token }), 403, "verification_required");
  // Task 21: approval, not an invitation, is what opens a published listing to another member.
  const invitationFreeRead = await api(`profile.get&profile_id=${saved.profile.id}`, { token: invitationFree.token });
  assert.equal(invitationFreeRead.status, 200, await invitationFreeRead.clone().text());
  await saveProfile(owner, "read-public", { headline: "Private again" });
  await expectError(await api(`profile.get&profile_id=${saved.profile.id}`, { token: verified.token }), 404, "profile_not_found");
  await expectError(await api(`profile.get&profile_id=${randomUUID()}`, { token: verified.token }), 404, "profile_not_found");
  await expectError(await api("profile.get&profile_id=not-a-uuid", { token: verified.token }), 422, "profile_id_required");
});

hostedCase("publication denies pending identity and requires an approved portfolio item", async () => {
  const pending = await fixture("publish-pending", { approved: false });
  const pendingSaved = await saveProfile(pending, "publish-pending");
  await insertPortfolio(pendingSaved.profile.id);
  await expectError(await api("profile.publish", { method: "POST", token: pending.token, key: randomUUID(), body: { profileId: pendingSaved.profile.id } }), 403, "verification_required");

  const owner = await fixture("publish-no-work");
  const saved = await saveProfile(owner, "publish-no-work");
  const response = await api("profile.publish", { method: "POST", token: owner.token, key: randomUUID(), body: { profileId: saved.profile.id } });
  await expectError(response, 409, "publication_required");
  const { data: idempotency, error } = await service.from("idempotency_keys").select("id").eq("actor_id", owner.id).eq("route", "marketplace_profile_publish");
  assert.equal(error, null);
  assert.deepEqual(idempotency, [], "Failed publication must roll back its idempotency row");
});

hostedCase("only approved portfolio counts and publication replay rechecks current eligibility", async () => {
  const owner = await fixture("publish-approved");
  const outsider = await fixture("publish-outsider");
  const saved = await saveProfile(owner, "publish-approved");
  for (const status of ["pending", "rejected", "hidden"]) await insertPortfolio(saved.profile.id, status);
  await expectError(await api("profile.publish", { method: "POST", token: owner.token, key: randomUUID(), body: { profileId: saved.profile.id } }), 409, "publication_required");
  await expectError(await api("profile.publish", { method: "POST", token: outsider.token, key: randomUUID(), body: { profileId: saved.profile.id } }), 404, "profile_not_found");
  const approvedId = await insertPortfolio(saved.profile.id, "approved");
  const key = randomUUID();
  const published = await api("profile.publish", { method: "POST", token: owner.token, key, body: { profileId: saved.profile.id } });
  assert.equal(published.status, 200);
  const publishedBody = await payload(published);
  assert.equal(publishedBody.profile.visibility, "public");
  assert.deepEqual(publishedBody.profile.roles, ["actor"]);
  assert.deepEqual(publishedBody.profile.skills, ["actor-screen"]);
  assert.equal((await service.from("portfolio_items").delete().eq("id", approvedId)).error, null);
  await expectError(await api("profile.publish", { method: "POST", token: owner.token, key, body: { profileId: saved.profile.id } }), 409, "publication_required");
  await insertPortfolio(saved.profile.id, "approved");
  const replay = await api("profile.publish", { method: "POST", token: owner.token, key, body: { profileId: saved.profile.id } });
  assert.equal(replay.status, 200);
  assert.deepEqual(await payload(replay), publishedBody);
  const { data: audits, error } = await service.from("audit_events").select("id").eq("actor_id", owner.id).eq("action", "profile.publish");
  assert.equal(error, null);
  assert.equal(audits.length, 1);
});

hostedCase("verification requires a profile, is self-serve, maps status, and permits one pending case", async () => {
  const noProfile = await fixture("verify-no-profile", { approved: false });
  await expectError(await api("verification.create", { method: "POST", token: noProfile.token, key: randomUUID(), body: {} }), 409, "profile_required");
  // identityEvidence is what lets the verification page decide whether an evidence upload control is
  // honest: media.ts refuses verification-private while MARKETPLACE_IDENTITY_EVIDENCE_ENABLED is
  // false, so the shipped contract must say so instead of offering a control that can only fail.
  assert.deepEqual(await payload(await api("verification.status", { token: noProfile.token })), { ok: true, verification: null, identityEvidence: false });
  const invitationFree = await fixture("verify-invitation-free", { approved: false, invited: false });
  await saveProfile(invitationFree, "verify-invitation-free");
  // Task 21: verification is self-serve now, so the member whose pilot invite was never issued must be able
  // to open their own case; only an absent attestation or inactive account may stop them.
  const openCase = await api("verification.create", { method: "POST", token: invitationFree.token, key: randomUUID(), body: {} });
  assert.equal(openCase.status, 201, await openCase.clone().text());
  assert.equal((await payload(openCase)).verification.status, "pending");

  const actor = await fixture("verify-pending", { approved: false });
  await saveProfile(actor, "verify-pending");
  const key = randomUUID();
  const first = await api("verification.create", { method: "POST", token: actor.token, key, body: {} });
  assert.equal(first.status, 201);
  const firstBody = await payload(first);
  assert.deepEqual(Object.keys(firstBody.verification).sort(), ["createdAt", "id", "rejectionReason", "reviewedAt", "reviewedBy", "status", "storagePath", "updatedAt", "userId"]);
  assert.equal(firstBody.verification.status, "pending");
  assert.equal(firstBody.verification.storagePath, null);
  const replay = await api("verification.create", { method: "POST", token: actor.token, key, body: {} });
  assert.equal(replay.status, 201);
  assert.deepEqual(await payload(replay), firstBody);
  const existing = await api("verification.create", { method: "POST", token: actor.token, key: randomUUID(), body: {} });
  assert.equal(existing.status, 200);
  assert.equal((await payload(existing)).verification.id, firstBody.verification.id);
  assert.deepEqual(await payload(await api("verification.status", { token: actor.token })), { ok: true, verification: firstBody.verification, identityEvidence: false });
  const { data: cases, error } = await service.from("verification_cases").select("id").eq("user_id", actor.id);
  assert.equal(error, null);
  assert.deepEqual(cases, [{ id: firstBody.verification.id }]);
  const { data: audits, error: auditError } = await service.from("audit_events").select("id").eq("actor_id", actor.id).eq("action", "verification.create");
  assert.equal(auditError, null);
  assert.equal(audits.length, 1);
});

hostedCase("concurrent verification creation yields exactly one case and one audit", async () => {
  const actor = await fixture("verify-concurrent", { approved: false });
  await saveProfile(actor, "verify-concurrent");
  const responses = await Promise.all(Array.from({ length: 4 }, () => api("verification.create", {
    method: "POST", token: actor.token, key: randomUUID(), body: {},
  })));
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 200, 200, 201]);
  const bodies = await Promise.all(responses.map(payload));
  assert.equal(new Set(bodies.map((body) => body.verification.id)).size, 1);
  const { data: cases, error } = await service.from("verification_cases").select("id").eq("user_id", actor.id);
  assert.equal(error, null);
  assert.equal(cases.length, 1);
  const { data: audits, error: auditError } = await service.from("audit_events").select("id").eq("actor_id", actor.id).eq("action", "verification.create");
  assert.equal(auditError, null);
  assert.equal(audits.length, 1);
});

hostedCase("a rejected verification case is locked and own-only status remains RLS protected", async () => {
  const actor = await fixture("verify-rejected", { approved: false });
  const outsider = await fixture("verify-outsider", { approved: false });
  await saveProfile(actor, "verify-rejected");
  const created = await api("verification.create", { method: "POST", token: actor.token, key: randomUUID(), body: {} });
  assert.equal(created.status, 201);
  const verification = (await payload(created)).verification;
  const reviewed = await service.from("verification_cases").update({
    status: "rejected", reviewed_at: new Date().toISOString(), rejection_reason: "Synthetic evidence could not be verified",
  }).eq("id", verification.id);
  assert.equal(reviewed.error, null);
  await expectError(await api("verification.create", { method: "POST", token: actor.token, key: randomUUID(), body: {} }), 409, "verification_locked");
  const status = await payload(await api("verification.status", { token: actor.token }));
  assert.equal(status.verification.id, verification.id);
  assert.equal(status.verification.status, "rejected");
  assert.equal(status.verification.rejectionReason, "Synthetic evidence could not be verified");
  assert.deepEqual(await payload(await api("verification.status", { token: outsider.token })), { ok: true, verification: null, identityEvidence: false });
  const direct = await outsider.client.from("verification_cases").select("id").eq("id", verification.id);
  assert.equal(direct.error, null);
  assert.deepEqual(direct.data, []);
});

hostedCase("profile and verification schema has hardened service-only ACLs and lifecycle constraints", async () => {
  const [schema] = linkedQuery(`
    select
      (select count(*)::int from pg_catalog.pg_type t join pg_catalog.pg_namespace n on n.oid = t.typnamespace
        where n.nspname = 'public' and t.typtype = 'e' and t.typname in ('verification_case_status','portfolio_kind','moderation_status')) as enums,
      (select count(*)::int from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname in ('verification_cases','portfolio_items') and c.relkind = 'r') as tables,
      (select count(*)::int from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname in ('verification_cases','portfolio_items') and c.relrowsecurity) as rls_tables,
      (select count(*)::int from pg_catalog.pg_policies where schemaname = 'public' and tablename = 'portfolio_items') as portfolio_policies,
      (select count(*)::int from pg_catalog.pg_policies where schemaname = 'public' and tablename = 'verification_cases') as verification_policies,
      (select count(*)::int from pg_catalog.pg_indexes where schemaname = 'public' and tablename = 'portfolio_items' and indexname = 'portfolio_profile_idx') as portfolio_indexes,
      (select count(*)::int from pg_catalog.pg_indexes where schemaname = 'public' and tablename = 'verification_cases' and indexname = 'verification_queue_idx') as verification_indexes,
      (select count(*)::int from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('marketplace_profile_upsert','marketplace_profile_publish','marketplace_verification_create')) as rpcs,
      (select count(*)::int from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('marketplace_profile_upsert','marketplace_profile_publish','marketplace_verification_create')
          and p.prosecdef and p.proconfig @> array['search_path=public']) as safe_rpcs,
      (select count(*)::int from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        cross join lateral pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
        left join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and c.relname = 'portfolio_items' and (acl.grantee = 0 or r.rolname in ('anon','authenticated'))) as portfolio_client_grants,
      (select count(*)::int from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        cross join lateral pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
        join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and c.relname = 'verification_cases' and r.rolname = 'authenticated' and acl.privilege_type = 'SELECT') as verification_select_grants,
      (select count(*)::int from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        cross join lateral pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
        left join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and c.relname = 'verification_cases' and (acl.grantee = 0 or r.rolname in ('anon','authenticated')) and acl.privilege_type <> 'SELECT') as verification_other_client_grants,
      (select count(*)::int from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        cross join lateral pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl
        join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and c.relname in ('verification_cases','portfolio_items') and r.rolname = 'service_role') as service_table_grants,
      (select count(*)::int from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
        left join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and p.proname in ('marketplace_profile_upsert','marketplace_profile_publish','marketplace_verification_create')
          and acl.privilege_type = 'EXECUTE' and (acl.grantee = 0 or r.rolname in ('anon','authenticated'))) as client_rpc_grants,
      (select count(*)::int from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
        join pg_catalog.pg_roles r on r.oid = acl.grantee
        where n.nspname = 'public' and p.proname in ('marketplace_profile_upsert','marketplace_profile_publish','marketplace_verification_create')
          and acl.privilege_type = 'EXECUTE' and r.rolname = 'service_role') as service_rpc_grants;
  `);
  assert.deepEqual(schema, {
    enums: 3, tables: 2, rls_tables: 2, portfolio_policies: 2, verification_policies: 1,
    portfolio_indexes: 1, verification_indexes: 1, rpcs: 3, safe_rpcs: 3,
    portfolio_client_grants: 1, verification_select_grants: 1, verification_other_client_grants: 0,
    service_table_grants: 16, client_rpc_grants: 0, service_rpc_grants: 3,
  });
  const [verificationColumns] = linkedQuery(`
    select
      (select is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'verification_cases' and column_name = 'user_id') as user_nullable,
      (select count(*)::int from pg_catalog.pg_constraint where conrelid = 'public.verification_cases'::regclass and contype = 'u' and conkey = array[(select attnum from pg_catalog.pg_attribute where attrelid = 'public.verification_cases'::regclass and attname = 'user_id')]::smallint[]) as user_unique_constraints;
  `);
  assert.deepEqual(verificationColumns, { user_nullable: "NO", user_unique_constraints: 1 });

  const actor = await fixture("acl-member", { approved: false });
  await saveProfile(actor, "acl-member");
  assert.equal((await api("verification.create", { method: "POST", token: actor.token, key: randomUUID(), body: {} })).status, 201);
  for (const caller of [anonymous, actor.client]) {
    for (const rpc of ["marketplace_profile_upsert", "marketplace_profile_publish", "marketplace_verification_create"]) {
      const denied = await caller.rpc(rpc, rpcArgs(actor.id, rpc, {}));
      assert.equal(denied.error?.code, "42501", `${rpc} must reject client roles`);
    }
    const deniedWrite = await caller.from("portfolio_items").insert({
      profile_id: randomUUID(), kind: "link", external_url: "https://example.invalid/denied", title: "Denied", rights_declared_at: new Date().toISOString(),
    });
    assert.equal(deniedWrite.error?.code, "42501", "Portfolio writes must reject client roles");
  }
  const anonymousRead = await anonymous.from("portfolio_items").select("id").limit(1);
  assert.equal(anonymousRead.error?.code, "42501", "Anonymous portfolio reads must be denied");
  const ownProfile = await service.from("talent_profiles").select("id").eq("user_id", actor.id).single();
  assert.equal(ownProfile.error, null);
  const ownerRead = await actor.client.from("portfolio_items").select("id").eq("profile_id", ownProfile.data.id);
  assert.equal(ownerRead.error, null, "Task 8 permits the owner's narrow portfolio SELECT");
  assert.deepEqual(ownerRead.data, []);
  const own = await actor.client.from("verification_cases").select("id,status").eq("user_id", actor.id);
  assert.equal(own.error, null);
  assert.equal(own.data.length, 1);
  for (const operation of [
    () => actor.client.from("verification_cases").insert({ user_id: actor.id }),
    () => actor.client.from("verification_cases").update({ status: "approved" }).eq("user_id", actor.id),
    () => actor.client.from("verification_cases").delete().eq("user_id", actor.id),
  ]) assert.equal((await operation()).error?.code, "42501", "Verification writes must reject authenticated clients");
});

hostedCase("verification lifecycle checks reject inconsistent states and reviewer deletion preserves history", async () => {
  const actor = await fixture("lifecycle-owner", { approved: false });
  const reviewer = await fixture("lifecycle-reviewer");
  await saveProfile(actor, "lifecycle-owner");
  const base = { user_id: actor.id };
  const pending = await service.from("verification_cases").insert(base).select("id").single();
  assert.equal(pending.error, null);
  for (const update of [
    { reviewed_at: new Date().toISOString() },
    { rejection_reason: "Not pending" },
    { reviewed_by: reviewer.id },
  ]) {
    const invalid = await service.from("verification_cases").update(update).eq("id", pending.data.id);
    assert.equal(invalid.error?.code, "23514", `Pending state must reject ${JSON.stringify(update)}`);
  }
  const duplicate = await service.from("verification_cases").insert(base);
  assert.equal(duplicate.error?.code, "23505");
  const nullUser = await service.from("verification_cases").insert({ user_id: null });
  assert.equal(nullUser.error?.code, "23502");
  const approvedMissingTime = await service.from("verification_cases").update({ status: "approved" }).eq("id", pending.data.id);
  assert.equal(approvedMissingTime.error?.code, "23514");
  const approved = await service.from("verification_cases").update({ status: "approved", reviewed_at: new Date().toISOString(), reviewed_by: reviewer.id }).eq("id", pending.data.id);
  assert.equal(approved.error, null);
  const rejectedMissingReason = await service.from("verification_cases").update({ status: "rejected" }).eq("id", pending.data.id);
  assert.equal(rejectedMissingReason.error?.code, "23514");
  const rejectedBlankReason = await service.from("verification_cases").update({ status: "rejected", rejection_reason: "   " }).eq("id", pending.data.id);
  assert.equal(rejectedBlankReason.error?.code, "23514");
  const rejected = await service.from("verification_cases").update({ status: "rejected", rejection_reason: "Synthetic rejection" }).eq("id", pending.data.id);
  assert.equal(rejected.error, null);
  const deletion = linkedQueryOutcome(`delete from auth.users where id = '${reviewer.id}'::uuid;`);
  assert.equal(deletion.status, 0, `Reviewer deletion must preserve verification history: ${deletion.stderr}`);
  const { data: row, error } = await service.from("verification_cases").select("status,reviewed_by,reviewed_at,rejection_reason").eq("id", pending.data.id).single();
  assert.equal(error, null);
  assert.equal(row.status, "rejected");
  assert.equal(row.reviewed_by, null);
  assert.ok(row.reviewed_at);
  assert.equal(row.rejection_reason, "Synthetic rejection");
});

hostedCase("direct profile RPC input failures map to invalid_submission and roll back atomically", async () => {
  const actor = await fixture("direct-invalid", { approved: false });
  const valid = profileInput("direct-invalid");
  const invalid = [
    null, [], "not-an-object", {},
    { ...valid, extra: true },
    { ...valid, slug: "Not A Slug" },
    { ...valid, slug: "a".repeat(81) },
    { ...valid, headline: " " },
    { ...valid, headline: 42 },
    { ...valid, headline: "h".repeat(121) },
    { ...valid, bio: "" },
    { ...valid, city: "x".repeat(101) },
    { ...valid, languages: "Telugu" },
    { ...valid, languages: [] },
    { ...valid, languages: Array(11).fill("Telugu") },
    { ...valid, languages: [42] },
    { ...valid, languages: [" "] },
    { ...valid, collaborationModes: [] },
    { ...valid, collaborationModes: ["barter", "barter"] },
    { ...valid, collaborationModes: ["barter", "paid", "skill_exchange", "barter"] },
    { ...valid, collaborationModes: ["invalid"] },
    { ...valid, collaborationModes: [null] },
    { ...valid, collaborationModes: [42] },
    { ...valid, availability: "" },
    { ...valid, availability: 42 },
    { ...valid, availabilityStatus: "invalid" },
    { ...valid, roleIds: [] },
    { ...valid, roleIds: Array(9).fill("actor") },
    { ...valid, roleIds: [42] },
    { ...valid, roleIds: "actor" },
    { ...valid, roleIds: ["actor", "actor"] },
    { ...valid, skillIds: Array(31).fill("actor-screen") },
    { ...valid, skillIds: [42] },
    { ...valid, skillIds: ["actor-screen", "actor-screen"] },
    { ...valid, roleIds: ["writer"], skillIds: ["actor-screen"] },
  ];
  for (const body of invalid) {
    const result = await directRpc("marketplace_profile_upsert", actor.id, body);
    assert.match(result.error?.message ?? "", /^invalid_submission:/, `Direct invalid input must map safely: ${JSON.stringify(body)}`);
  }
  const { data: profiles, error } = await service.from("talent_profiles").select("id").eq("user_id", actor.id);
  assert.equal(error, null);
  assert.deepEqual(profiles, []);
  const { data: keys, error: keyError } = await service.from("idempotency_keys").select("id").eq("actor_id", actor.id);
  assert.equal(keyError, null);
  assert.deepEqual(keys, [], "Invalid direct input must not leave idempotency rows");
  for (const body of [{ profileId: "not-a-uuid" }, {}, { profileId: randomUUID(), extra: true }]) {
    const result = await directRpc("marketplace_profile_publish", actor.id, body);
    assert.match(result.error?.message ?? "", /^invalid_submission:/);
  }
  for (const body of [null, [], { extra: true }]) {
    const result = await directRpc("marketplace_verification_create", actor.id, body);
    assert.match(result.error?.message ?? "", /^invalid_submission:/);
  }
});

hostedCase("all transactional RPCs check attested or verified eligibility before idempotent replay", async () => {
  const actor = await fixture("eligibility-replay", { approved: false });
  await saveProfile(actor, "eligibility-replay");
  const upsertKey = randomUUID();
  const upsertBody = profileInput("eligibility-replay");
  const upsert = await api("profile.upsert", { method: "POST", token: actor.token, key: upsertKey, body: upsertBody });
  assert.equal(upsert.status, 200);
  const verificationKey = randomUUID();
  assert.equal((await api("verification.create", { method: "POST", token: actor.token, key: verificationKey, body: {} })).status, 201);
  assert.equal((await service.from("marketplace_users").update({ verification_status: "approved" }).eq("id", actor.id)).error, null);
  const profileId = (await payload(await api("profile.me", { token: actor.token }))).profile.id;
  await insertPortfolio(profileId);
  const publishKey = randomUUID();
  const publishBody = { profileId };
  assert.equal((await api("profile.publish", { method: "POST", token: actor.token, key: publishKey, body: publishBody })).status, 200);

  for (const update of [
    { adult_attested_at: null },
    { suspended_at: new Date().toISOString() },
    { deletion_requested_at: new Date().toISOString() },
    { deletion_completed_at: new Date().toISOString() },
  ]) {
    assert.equal((await service.from("marketplace_users").update(update).eq("id", actor.id)).error, null);
    for (const [rpc, body, key] of [
      ["marketplace_profile_upsert", upsertBody, upsertKey],
      ["marketplace_profile_publish", publishBody, publishKey],
      ["marketplace_verification_create", {}, verificationKey],
    ]) {
      const result = await directRpc(rpc, actor.id, body, { key });
      assert.match(result.error?.message ?? "", /^attestation_required:/, `${rpc} must check eligibility before replay`);
    }
    assert.equal((await service.from("marketplace_users").update({
      adult_attested_at: new Date().toISOString(), suspended_at: null,
      deletion_requested_at: null, deletion_completed_at: null,
    }).eq("id", actor.id)).error, null);
  }
  // Task 21: an un-issued pilot invitation must not stop an approved adult replaying their own accepted
  // submissions, so the same keys must come back without an authorization error.
  assert.equal((await service.from("marketplace_users").update({ invited_at: null }).eq("id", actor.id)).error, null);
  for (const [rpc, body, key] of [
    ["marketplace_profile_upsert", upsertBody, upsertKey],
    ["marketplace_profile_publish", publishBody, publishKey],
    ["marketplace_verification_create", {}, verificationKey],
  ]) {
    const result = await directRpc(rpc, actor.id, body, { key });
    assert.equal(result.error, null, `${rpc} must not require an invitation: ${result.error?.message ?? ""}`);
  }
  assert.equal((await service.from("marketplace_users").update({ verification_status: "pending" }).eq("id", actor.id)).error, null);
  const pendingPublish = await directRpc("marketplace_profile_publish", actor.id, publishBody, { key: publishKey });
  assert.match(pendingPublish.error?.message ?? "", /^verification_required:/, "Publish replay must re-check verified eligibility");
  assert.equal((await service.from("marketplace_users").update({ verification_status: "approved" }).eq("id", actor.id)).error, null);
  assert.equal((await service.from("marketplace_users").delete().eq("id", actor.id)).error, null);
  for (const [rpc, body, key] of [
    ["marketplace_profile_upsert", upsertBody, upsertKey],
    ["marketplace_profile_publish", publishBody, publishKey],
    ["marketplace_verification_create", {}, verificationKey],
  ]) {
    const result = await directRpc(rpc, actor.id, body, { key });
    assert.match(result.error?.message ?? "", /^attestation_required:/, "Deleted memberships must not replay success");
  }
});

hostedCase("HTTP replays fail closed for revoked sessions and unavailable or unattested memberships", async () => {
  const actor = await fixture("http-eligibility", { approved: false });
  await saveProfile(actor, "http-eligibility");
  const upsertKey = randomUUID();
  const upsertBody = profileInput("http-eligibility");
  assert.equal((await api("profile.upsert", { method: "POST", token: actor.token, key: upsertKey, body: upsertBody })).status, 200);
  const verificationKey = randomUUID();
  assert.equal((await api("verification.create", { method: "POST", token: actor.token, key: verificationKey, body: {} })).status, 201);
  assert.equal((await service.from("marketplace_users").update({ verification_status: "approved" }).eq("id", actor.id)).error, null);
  const profileId = (await payload(await api("profile.me", { token: actor.token }))).profile.id;
  await insertPortfolio(profileId);
  const publishKey = randomUUID();
  const publishBody = { profileId };
  assert.equal((await api("profile.publish", { method: "POST", token: actor.token, key: publishKey, body: publishBody })).status, 200);
  const replay = async (action, key, body) => api(action, { method: "POST", token: actor.token, key, body });

  assert.equal((await service.from("marketplace_users").update({ sessions_revoked_at: new Date(Date.now() + 60_000).toISOString() }).eq("id", actor.id)).error, null);
  for (const [action, key, body] of [
    ["profile.upsert", upsertKey, upsertBody], ["profile.publish", publishKey, publishBody], ["verification.create", verificationKey, {}],
  ]) await expectError(await replay(action, key, body), 401, "session_revoked");
  assert.equal((await service.from("marketplace_users").update({ sessions_revoked_at: null, suspended_at: new Date().toISOString() }).eq("id", actor.id)).error, null);
  await expectError(await replay("profile.upsert", upsertKey, upsertBody), 403, "account_suspended");
  assert.equal((await service.from("marketplace_users").update({ suspended_at: null, deletion_requested_at: new Date().toISOString() }).eq("id", actor.id)).error, null);
  await expectError(await replay("profile.upsert", upsertKey, upsertBody), 403, "account_unavailable");
  assert.equal((await service.from("marketplace_users").update({ deletion_requested_at: null, invited_at: null }).eq("id", actor.id)).error, null);
  // Task 21: an invitation is no longer an eligibility condition, so the member whose pilot invite was never
  // issued keeps replaying their own profile write. Only the missing attestation closes the door now.
  assert.equal((await replay("profile.upsert", upsertKey, upsertBody)).status, 200);
  assert.equal((await service.from("marketplace_users").update({ invited_at: new Date().toISOString(), adult_attested_at: null }).eq("id", actor.id)).error, null);
  await expectError(await replay("profile.upsert", upsertKey, upsertBody), 403, "attestation_required");
  assert.equal((await service.from("marketplace_users").update({ adult_attested_at: new Date().toISOString(), verification_status: "pending" }).eq("id", actor.id)).error, null);
  await expectError(await replay("profile.publish", publishKey, publishBody), 403, "verification_required");
  assert.equal((await service.from("marketplace_users").delete().eq("id", actor.id)).error, null);
  await expectError(await replay("profile.upsert", upsertKey, upsertBody), 403, "membership_missing");
});

test("hosted profile tests skip without explicit opt-in", () => {
  const result = spawnSync(process.execPath, [
    "--test", "--test-name-pattern=taxonomy.list gates on attestation|pending attested adult|profile and verification schema",
    fileURLToPath(new URL("./marketplace-profiles.test.mjs", import.meta.url)),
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
