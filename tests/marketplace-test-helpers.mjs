import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";

export const approvedSupabaseUrl = "https://vqftiupivwnqurdztxzi.supabase.co";
export const approvedFunctionsUrl = `${approvedSupabaseUrl}/functions/v1/marketplace`;
export const projectRef = "vqftiupivwnqurdztxzi";
export const base = process.env.MARKETPLACE_FUNCTIONS_URL ?? "http://127.0.0.1:54321/functions/v1/marketplace";
export const supabaseUrl = process.env.VITE_SUPABASE_URL ?? "http://127.0.0.1:54321";
const localHostnames = new Set(["localhost", "127.0.0.1", "[::1]"]);
const isLocal = localHostnames.has(new URL(supabaseUrl).hostname) && localHostnames.has(new URL(base).hostname);

if (!isLocal && (supabaseUrl !== approvedSupabaseUrl || base !== approvedFunctionsUrl)) {
  throw new Error("Refusing hosted calls: only the approved development project URLs are allowed");
}

export const hostedTestsEnabled = !isLocal && supabaseUrl === approvedSupabaseUrl && base === approvedFunctionsUrl
  && process.env.MARKETPLACE_HOSTED_DB_TESTS === "true";
const authOptions = { auth: { persistSession: false, autoRefreshToken: false } };
export const db = hostedTestsEnabled && process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY, authOptions)
  : null;
export const anonymous = hostedTestsEnabled && process.env.VITE_SUPABASE_ANON_KEY
  ? createClient(supabaseUrl, process.env.VITE_SUPABASE_ANON_KEY, authOptions)
  : null;
const supabaseCli = fileURLToPath(new URL("../node_modules/supabase/dist/supabase.js", import.meta.url));
export const onePixelPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6nWQAAAAASUVORK5CYII=", "base64");
const syntheticPrefix = `task7-media-${randomUUID()}-`;
const allUserIds = new Set();
const allObjects = new Map();
const allRequestIds = new Set();
let userIds = new Set();
let objects = new Map();
let correlationIds = new Set();
let rateLimitSubjects = new Set();
let sequence = 0;

const uuidList = (values) => [...values].map((value) => `'${value}'::uuid`).join(",");

// The residue sweeps expand every synthetic user and request id into the SQL text, so the query
// outgrows the Windows command-line limit long before Postgres does; the CLI reads it from a file.
function writeFileBackedQuery(sql) {
  const file = join(tmpdir(), `marketplace-linked-query-${randomUUID()}.sql`);
  writeFileSync(file, sql, "utf8");
  return { file, argv: [supabaseCli, "db", "query", "--linked", "--project-ref", projectRef, "--output", "json", "--file", file] };
}

function requireLinkedSql() {
  assert.ok(hostedTestsEnabled && supabaseUrl === approvedSupabaseUrl && base === approvedFunctionsUrl,
    "Linked SQL requires exact approved hosted URLs and explicit opt-in");
}

function runLinkedQuery(sql) {
  const query = writeFileBackedQuery(sql);
  try {
    const result = spawnSync(process.execPath, query.argv, { encoding: "utf8", env: process.env });
    return {
      status: result.status,
      stdout: (result.stdout ?? "").trim(),
      stderr: (result.stderr ?? result.error?.message ?? "Linked SQL command failed").trim(),
    };
  } finally {
    unlinkSync(query.file);
  }
}

const transientLinkedQueryFailure = /upstream connect error|login role status 50|login role: request timed out|connection termination|unexpected status 5\d\d:/i;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const retryDelay = (attempt) => 1500 * attempt;

// The hosted management plane intermittently fails the CLI's login-role step, and t12-full-r1.log:377
// shows the same fault under two wordings: "login role status 50x" and "failed to initialise login role:
// request timed out". Full gates r4 (:1005) and r5 (:1089) each lost one assertion to a third family: the
// management API's own envelope, `unexpected status 500: {"message":"Failed to check user auth status"}` and
// `… {"message":"Failed to run sql query","errorEventId":…}`. Neither wording can come from Postgres — a real
// SQL error arrives with the server's message and a SQLSTATE — so retrying it cannot mask a defect, and the
// statements on this path are idempotent deletes that either finished or never started. A genuine SQL error
// still fails on the first attempt, and the retry cap still stops at three.
//
// The envelope clause was widened from `5xx: {"message":"Failed to` to any 5xx after t6-suite7.log:213 lost a
// cleanup to `unexpected status 524: <!DOCTYPE html> …`: that is Cloudflare's own page from the edge, so the
// CLI never reached Postgres. The status code is what carries the meaning — every Postgres rejection this
// suite has produced arrived with a SQLSTATE and a 400-class status, which the three locked cases in
// tests/marketplace-api-foundation.test.mjs keep out of the retry set.
export function isTransientLinkedQueryFailure(outcome, attempt) {
  return attempt < 3 && transientLinkedQueryFailure.test(outcome.stderr || outcome.stdout);
}

// Two hosted reads in cleanup — the Auth user listing and the Storage listing — go through supabase-js
// rather than the CLI, so a 5xx from the same edge arrives as an error object instead of CLI stderr.
// t6-suite7.log:1376 lost `Storage listing failed for deliverables-private` this way. The status decides:
// 5xx means the read never completed and says nothing about which rows exist, while a 4xx is the contract
// refusing the read and has to stay a reported cleanup failure.
export function isTransientListingFailure(error) {
  const status = Number(error?.statusCode ?? error?.status ?? 0);
  if (status) return status >= 500;
  return /socket hang up|timed out|terminated|ECONNRESET|ENOTFOUND|upstream connect error|FetchError|AuthRetryableFetchError/i
    .test(`${error?.name ?? ""} ${error?.message ?? ""}`);
}

export async function retryListing(read) {
  for (let attempt = 1; ; attempt += 1) {
    const result = await read();
    if (!result.error || attempt === 3 || !isTransientListingFailure(result.error)) return result;
    await new Promise((resolve) => setTimeout(resolve, retryDelay(attempt)));
  }
}

export function linkedQuery(sql) {
  requireLinkedSql();
  for (let attempt = 1; ; attempt += 1) {
    const result = runLinkedQuery(sql);
    if (result.status === 0) {
      if (!result.stdout) return [];
      const parsed = JSON.parse(result.stdout);
      return Array.isArray(parsed) ? parsed : [parsed];
    }
    assert.ok(isTransientLinkedQueryFailure(result, attempt), `Linked development SQL query failed: ${result.stderr || result.stdout}`);
    sleepSync(retryDelay(attempt));
  }
}

export async function linkedQueryAsync(sql) {
  requireLinkedSql();
  const query = writeFileBackedQuery(sql);
  try {
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, query.argv, { env: process.env });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout: stdout.trim(), stderr: stderr.trim() }));
      });
      if (outcome.status === 0 || !isTransientLinkedQueryFailure(outcome, attempt)) return outcome;
      await new Promise((resolve) => setTimeout(resolve, retryDelay(attempt)));
    }
  } finally {
    unlinkSync(query.file);
  }
}

export function actionQuery(action) {
  const separator = action.indexOf("&");
  const name = separator === -1 ? action : action.slice(0, separator);
  const query = separator === -1 ? "" : action.slice(separator + 1);
  const search = new URLSearchParams({ action: name });
  for (const [key, value] of new URLSearchParams(query)) {
    if (key === "action") throw new Error(`actionQuery("${action}") carries a trailing action= key`);
    search.set(key, value);
  }
  return search.toString();
}

async function requestWithContext(response) {
  const correlationId = response.headers.get("x-correlation-id");
  if (correlationId) correlationIds.add(correlationId);
  return response;
}

export async function call(action, token, body, key = randomUUID()) {
  return requestWithContext(await fetchWithGatewayRetry(`${base}?${actionQuery(action)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(body),
  }));
}

export async function get(action, token) {
  return requestWithContext(await fetchWithGatewayRetry(`${base}?${actionQuery(action)}`, { headers: { Authorization: `Bearer ${token}` } }));
}

export async function payload(response) {
  return response.json();
}

function carriesErrorContract(body) {
  try {
    const parsed = JSON.parse(body);
    return parsed?.ok === false && typeof parsed?.error?.code === "string";
  } catch { return false; }
}

// The hosted edge intermittently answers a bare 5xx before the Function runs, while every
// application 5xx carries the JSON error contract, so only a body-less gateway response is retried:
// three retries (four attempts, nine seconds of backoff) maximum. `init` is replayed verbatim, so a
// retried POST keeps the caller's Idempotency-Key. media.signUpload is the single non-key-backed
// POST here; a replay can only add an unattached grant, which cleanup and the residue sweep bound.
export async function fetchWithGatewayRetry(url, init) {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(url, init);
    if (response.status < 502) return response;
    if (attempt > 3 || carriesErrorContract(await response.clone().text())) return response;
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, retryDelay(attempt)));
  }
}

export async function expectError(response, status, code, detail = "") {
  assert.equal(response.status, status, `Expected HTTP ${status}, received ${response.status}${detail ? `: ${detail}` : ""}`);
  const body = await payload(response);
  assert.equal(body.ok, false);
  assert.equal(body.error.code, code);
  return body;
}

export function authenticatedDb(token) {
  return createClient(supabaseUrl, process.env.VITE_SUPABASE_ANON_KEY, {
    ...authOptions, global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

export async function user({ approved = true, role = "member", adult = true, invited = true, session = true } = {}) {
  assert.ok(db && anonymous, "Hosted fixtures require explicit opt-in and configured clients");
  const email = `${syntheticPrefix}${sequence++}@example.invalid`;
  const password = `Task7!${randomBytes(24).toString("base64url")}`;
  const created = await db.auth.admin.createUser({ email, password, email_confirm: true });
  assert.equal(created.error, null, "Synthetic Auth user creation failed");
  const id = created.data.user.id;
  userIds.add(id);
  allUserIds.add(id);
  rateLimitSubjects.add(`user:${id}`);
  const now = new Date().toISOString();
  const updated = await db.from("marketplace_users").update({
    verification_status: approved ? "approved" : "pending",
    adult_attested_at: adult ? now : null,
    invited_at: invited ? now : null,
    role,
  }).eq("id", id).select("id").single();
  assert.equal(updated.error, null, "Synthetic membership setup failed");
  const client = authenticatedClient();
  // The privacy flow has to sign the same account in again after its first session is revoked, so the
  // credentials stay on the fixture instead of being regenerated by each test file.
  const account = { id, email, password, client };
  if (!session) return Object.assign(account, { token: null });
  const signed = await client.auth.signInWithPassword({ email, password });
  assert.equal(signed.error, null, "Synthetic sign-in failed");
  return Object.assign(account, { token: signed.data.session.access_token });
}

function authenticatedClient() {
  return createClient(supabaseUrl, process.env.VITE_SUPABASE_ANON_KEY, authOptions);
}

export async function createProfile(userId, overrides = {}) {
  assert.ok(db, "Profile fixtures require hosted opt-in");
  const inserted = await db.from("talent_profiles").insert({
    user_id: userId,
    slug: `task7-${randomUUID()}`,
    headline: "Actor",
    bio: "Screen actor",
    city: "Hyderabad",
    languages: ["English"],
    collaboration_modes: ["skill_exchange"],
    availability: "Now",
    availability_status: "available",
    visibility: "private",
    ...overrides,
  }).select("*").single();
  assert.equal(inserted.error, null, "Synthetic profile creation failed");
  return inserted.data;
}

export async function createPublicProfile(userId, overrides = {}) {
  return createProfile(userId, { visibility: "public", ...overrides });
}

export async function seedProfileLinks(profileId, { roleIds = ["actor"], skillIds = ["actor-screen"] } = {}) {
  assert.ok(db, "Taxonomy link fixtures require hosted opt-in");
  assert.ok(roleIds.length > 0 && skillIds.length > 0, "Synthetic profiles need role and skill links");
  const roles = await db.from("roles").select("id").in("id", roleIds).eq("active", true);
  const skills = await db.from("skills").select("id").in("id", skillIds).eq("active", true);
  assert.equal(roles.error, null);
  assert.equal(skills.error, null);
  assert.equal(roles.data.length, roleIds.length, "Fixture roles must exist and be active");
  assert.equal(skills.data.length, skillIds.length, "Fixture skills must exist and be active");
  assert.equal((await db.from("profile_roles").delete().eq("profile_id", profileId)).error, null);
  assert.equal((await db.from("profile_skills").delete().eq("profile_id", profileId)).error, null);
  assert.equal((await db.from("profile_roles").insert(roleIds.map((roleId) => ({ profile_id: profileId, role_id: roleId })))).error, null);
  assert.equal((await db.from("profile_skills").insert(skillIds.map((skillId) => ({ profile_id: profileId, skill_id: skillId })))).error, null);
}

export async function createPortfolioItem(profileId, overrides = {}) {
  assert.ok(db, "Portfolio fixtures require hosted opt-in");
  const inserted = await db.from("portfolio_items").insert({
    profile_id: profileId, kind: "link", storage_path: null, external_url: "https://example.invalid/work",
    title: "Synthetic portfolio", description: "", rights_declared_at: new Date().toISOString(),
    moderation_status: "pending", sort_order: 0, ...overrides,
  }).select("*").single();
  assert.equal(inserted.error, null, "Synthetic portfolio creation failed");
  return inserted.data;
}

export function portfolioInput(profileId, overrides = {}) {
  return {
    profileId, kind: "link", storagePath: null, externalUrl: "https://example.invalid/work",
    title: "Synthetic work", description: "", rightsDeclared: true, ...overrides,
  };
}

function trackObject(bucket, path) {
  const object = { bucket, path };
  objects.set(`${bucket}:${path}`, object);
  allObjects.set(`${bucket}:${path}`, object);
}

// Lets task files register Storage objects they created outside upload()/serviceUpload()
// (for example hand-rolled deliverable tickets) so residue checks stay exact.
export function trackStorageObject(bucket, path) {
  assert.match(bucket, /^[a-z0-9-]+$/, "Tracked Storage bucket must be explicit");
  assert.ok(typeof path === "string" && path.length > 0, "Tracked Storage path must be explicit");
  trackObject(bucket, path);
}

export async function upload(actor, bucket, { mimeType = "image/png", sizeBytes = onePixelPng.length, filename = "evidence.png", bytes = onePixelPng } = {}) {
  const response = await call("media.signUpload", actor.token, { bucket, filename, mimeType, sizeBytes });
  assert.equal(response.status, 200, `Synthetic upload ticket failed with HTTP ${response.status}`);
  const ticket = await payload(response);
  assert.ok(ticket.path);
  trackObject(bucket, ticket.path);
  const stored = await fetch(ticket.signedUrl, {
    method: "PUT", headers: { "Content-Type": mimeType, "x-upsert": "false" }, body: bytes,
  });
  assert.equal(stored.ok, true, `Synthetic Storage upload failed with HTTP ${stored.status}`);
  return ticket.path;
}

export async function serviceUpload(userId, bucket, path, { mimeType = "image/png", bytes = onePixelPng } = {}) {
  assert.ok(db, "Service Storage fixtures require hosted opt-in");
  const result = await db.storage.from(bucket).upload(path, bytes, { contentType: mimeType, upsert: false });
  assert.equal(result.error, null, "Synthetic service Storage upload failed");
  trackObject(bucket, path);
  return path;
}

export function rpcArgs(actorId, rpc, body, { key = randomUUID(), hash, correlationId = randomUUID() } = {}) {
  correlationIds.add(correlationId);
  return {
    p_actor: actorId, p_route: rpc, p_key: key,
    p_request_hash: hash ?? createHash("sha256").update(JSON.stringify(body)).digest("hex"),
    p_payload: body, p_correlation_id: correlationId,
  };
}

export async function directRpc(rpc, actorId, body, options) {
  assert.ok(db, "Direct RPC fixtures require hosted opt-in");
  return db.rpc(rpc, rpcArgs(actorId, rpc, body, options));
}

async function listSyntheticUsers(cleanupErrors) {
  const users = [];
  for (let page = 1; ; page += 1) {
    const { data, error } = await retryListing(() => db.auth.admin.listUsers({ page, perPage: 1000 }));
    if (error) {
      cleanupErrors.push(`Auth listing page ${page} failed: ${error.code ?? error.status ?? error.name ?? "no code"} ${error.message ?? ""}`.trim());
      return [];
    }
    users.push(...data.users.filter((entry) => entry.email?.startsWith(syntheticPrefix)));
    if (data.users.length < 1000) return users;
  }
}

async function listObjects(bucket, prefix, cleanupErrors) {
  const found = [];
  for (let page = 0; ; page += 1) {
    const { data, error } = await retryListing(() => db.storage.from(bucket).list(prefix, { limit: 1000, offset: page * 1000, sortBy: { column: "name", order: "asc" } }));
    if (error) {
      cleanupErrors.push(`Storage listing failed for ${bucket}: ${error.statusCode ?? error.status ?? error.name ?? "no code"} ${error.message ?? ""}`.slice(0, 200));
      return found;
    }
    found.push(...data);
    if (data.length < 1000) return found;
  }
}

// A non-zero CLI exit is only half the evidence: the reason lives on the child's stderr, and a
// cleanup failure that cannot say why is undebuggable after the run has moved on.
export function cleanupFailure(stage, outcome) {
  const reason = `${outcome.stderr ?? ""} ${outcome.stdout ?? ""}`.replace(/\s+/g, " ").trim().slice(0, 240);
  return `${stage} failed (exit ${outcome.status}): ${reason || "the command produced no output"}`;
}

async function cleanup() {
  if (!hostedTestsEnabled) return;
  const cleanupErrors = [];
  const listedUsers = await listSyntheticUsers(cleanupErrors);
  for (const entry of listedUsers) userIds.add(entry.id);
  const ids = [...userIds];
  const [tables] = linkedQuery(`
    select
      to_regclass('public.talent_profiles') is not null as has_profiles,
      to_regclass('public.verification_cases') is not null as has_verification,
      to_regclass('public.portfolio_items') is not null as has_portfolio,
      to_regclass('public.media_upload_grants') is not null as has_grants,
      to_regclass('public.briefs') is not null as has_briefs,
      to_regclass('public.brief_invites') is not null as has_brief_invites,
      to_regclass('public.blocks') is not null as has_blocks,
      to_regclass('public.requests') is not null as has_requests,
      to_regclass('public.conversations') is not null as has_conversations,
      to_regclass('public.messages') is not null as has_messages,
      to_regclass('public.agreements') is not null as has_agreements,
      to_regclass('public.submissions') is not null as has_submissions,
      to_regclass('public.submission_files') is not null as has_submission_files,
      to_regclass('public.analytics_events') is not null as has_analytics,
      to_regclass('public.notifications') is not null as has_notifications,
      to_regclass('public.jobs') is not null as has_jobs,
      (select count(*)::int from storage.buckets where id in ('portfolio-private','verification-private','deliverables-private')) as storage_buckets;
  `);
  const profileIds = [];
  const briefIds = [];
  const requestIds = [];
  const conversationIds = [];
  if (tables.has_requests && ids.length) {
    const { data, error } = await db.from("requests").select("id").or(`sender_id.in.(${ids.join(",")}),recipient_user_id.in.(${ids.join(",")})`);
    if (error) cleanupErrors.push("Synthetic request discovery failed");
    else requestIds.push(...data.map((row) => row.id));
  }
  for (const requestId of requestIds) allRequestIds.add(requestId);
  // Task 10 child rows must leave before their requests in every run, so they
  // are deleted explicitly child-first. Completion analytics key only on
  // requestId (no FK), so the properties match reaches collaboration_completed, request_sent,
  // request_responded, agreement_signed and submission_created. Task 12's events key on something else
  // entirely — brief_published on the brief, verification_* on caseId, block_created on blockedUserId,
  // report_created and review_created on no request at all — so those rows are only reachable through the
  // actor-keyed delete below, which is why collaboration_completed stays on the properties match (0008
  // inserts it with no actor_id on purpose: analytics must not identify who finished a collaboration).
  if (requestIds.length && tables.has_submission_files) {
    const deletion = await linkedQueryAsync(`delete from public.submission_files where submission_id in (select id from public.submissions where request_id in (${uuidList(requestIds)}));`);
    if (deletion.status !== 0) cleanupErrors.push(cleanupFailure("Synthetic submission-file cleanup", deletion));
  }
  if (requestIds.length && tables.has_submissions) {
    const deletion = await linkedQueryAsync(`delete from public.submissions where request_id in (${uuidList(requestIds)});`);
    if (deletion.status !== 0) cleanupErrors.push(cleanupFailure("Synthetic submission cleanup", deletion));
  }
  if (requestIds.length && tables.has_agreements) {
    const deletion = await linkedQueryAsync(`delete from public.agreements where request_id in (${uuidList(requestIds)});`);
    if (deletion.status !== 0) cleanupErrors.push(cleanupFailure("Synthetic agreement cleanup", deletion));
  }
  if (requestIds.length && tables.has_analytics) {
    const deletion = await linkedQueryAsync(`delete from public.analytics_events where (properties->>'requestId') in (${requestIds.map((value) => `'${value}'`).join(",")});`);
    if (deletion.status !== 0) cleanupErrors.push(cleanupFailure("Synthetic completion-analytics cleanup", deletion));
  }
  if (tables.has_analytics && ids.length) {
    const deletion = await linkedQueryAsync(`delete from public.analytics_events where actor_id in (select unnest(array[${uuidList(ids)}]::uuid[]));`);
    if (deletion.status !== 0) cleanupErrors.push(cleanupFailure("Synthetic actor-keyed analytics cleanup", deletion));
  }
  if (tables.has_conversations && requestIds.length) {
    const { data, error } = await db.from("conversations").select("id").in("request_id", requestIds);
    if (error) cleanupErrors.push("Synthetic conversation discovery failed");
    else conversationIds.push(...data.map((row) => row.id));
  }
  if (tables.has_messages && conversationIds.length) {
    const { error } = await db.from("messages").delete().in("conversation_id", conversationIds);
    if (error) cleanupErrors.push("Synthetic message cleanup failed");
  }
  if (tables.has_notifications && ids.length) {
    const { error } = await db.from("notifications").delete().in("user_id", ids);
    if (error) cleanupErrors.push("Synthetic notification cleanup failed");
  }
  if (tables.has_requests && requestIds.length) {
    const { error } = await db.from("requests").delete().in("id", requestIds);
    if (error) cleanupErrors.push("Synthetic request cleanup failed");
  }
  if (tables.has_briefs && ids.length) {
    const { data, error } = await db.from("briefs").select("id").in("owner_id", ids);
    if (error) cleanupErrors.push("Synthetic brief discovery failed");
    else briefIds.push(...data.map((row) => row.id));
  }
  if (tables.has_brief_invites && briefIds.length) {
    const { error } = await db.from("brief_invites").delete().in("brief_id", briefIds);
    if (error) cleanupErrors.push("Synthetic invitation cleanup failed");
  }
  if (tables.has_blocks && ids.length) {
    const { error } = await db.from("blocks").delete().or(`blocker_id.in.(${ids.join(",")}),blocked_id.in.(${ids.join(",")})`);
    if (error) cleanupErrors.push("Synthetic block cleanup failed");
  }
  if (tables.has_briefs && ids.length) {
    const { error } = await db.from("briefs").delete().in("owner_id", ids);
    if (error) cleanupErrors.push("Synthetic brief cleanup failed");
  }
  if (tables.has_profiles && ids.length) {
    const { data, error } = await db.from("talent_profiles").select("id").in("user_id", ids);
    if (error) cleanupErrors.push("Synthetic profile discovery failed");
    else profileIds.push(...data.map((row) => row.id));
  }
  if (tables.has_grants && ids.length) {
    const { error } = await db.from("media_upload_grants").delete().in("user_id", ids);
    if (error) cleanupErrors.push("Synthetic media grant cleanup failed");
  }
  if (tables.storage_buckets) {
    for (const { bucket, path } of objects.values()) {
      const { error } = await db.storage.from(bucket).remove([path]);
      if (error) cleanupErrors.push(`Exact Storage cleanup failed for ${bucket}/${path}`);
    }
    for (const id of ids) {
      for (const bucket of ["portfolio-private", "verification-private", "deliverables-private"]) {
        const objects = await listObjects(bucket, id, cleanupErrors);
        if (objects.length) {
          const { error } = await db.storage.from(bucket).remove(objects.map((entry) => `${id}/${entry.name}`));
          if (error) cleanupErrors.push(`Synthetic Storage cleanup failed for ${bucket}`);
        }
      }
    }
  }
  if (correlationIds.size) {
    const { error } = await db.from("audit_events").delete().in("correlation_id", [...correlationIds]);
    if (error) cleanupErrors.push("Synthetic audit cleanup failed");
  }
  if (ids.length) {
    const { error } = await db.from("idempotency_keys").delete().in("actor_id", ids);
    if (error) cleanupErrors.push("Synthetic idempotency cleanup failed");
  }
  if (rateLimitSubjects.size) {
    const { error } = await db.from("rate_limits").delete().in("subject", [...rateLimitSubjects]);
    if (error) cleanupErrors.push("Synthetic rate-limit cleanup failed");
  }
  if (tables.has_jobs && ids.length) {
    const { data: jobs, error } = await db.from("jobs").select("id,payload");
    if (error) cleanupErrors.push("Synthetic job discovery failed");
    else {
      const jobIds = jobs.filter((job) => ids.some((id) => JSON.stringify(job.payload).includes(id))).map((job) => job.id);
      if (jobIds.length) {
        const deletion = await db.from("jobs").delete().in("id", jobIds);
        if (deletion.error) cleanupErrors.push("Synthetic job cleanup failed");
      }
    }
  }
  if (ids.length) {
    const deletion = await linkedQueryAsync(`delete from auth.users where id in (${uuidList(ids)});`);
    if (deletion.status !== 0) cleanupErrors.push(cleanupFailure("Synthetic Auth deletion", deletion));
  }

  const remainingUsers = await listSyntheticUsers(cleanupErrors);
  assert.deepEqual(remainingUsers, [], "No synthetic Auth users may remain");
  if (ids.length) {
    const [sessions] = linkedQuery(`select count(*)::int as count from auth.sessions where user_id in (${uuidList(ids)});`);
    assert.equal(sessions.count, 0, "Synthetic Auth sessions must be removed");
    for (const [table, column, values] of [
      ["marketplace_users", "id", ids], ["idempotency_keys", "actor_id", ids],
      ["talent_profiles", "user_id", ids], ["verification_cases", "user_id", ids],
      ...(tables.has_grants ? [["media_upload_grants", "user_id", ids]] : []),
    ]) {
      const { data, error } = await db.from(table).select(column).in(column, values);
      if (error) cleanupErrors.push(`${table} residue verification failed`);
      else assert.deepEqual(data, [], `No synthetic ${table} rows may remain`);
    }
    if (profileIds.length) {
      const { data, error } = await db.from("portfolio_items").select("id").in("profile_id", profileIds);
      if (error) cleanupErrors.push("Portfolio residue verification failed");
      else assert.deepEqual(data, [], "No synthetic portfolio rows may remain");
      for (const table of ["profile_roles", "profile_skills"]) {
        const { data: rows, error: rowError } = await db.from(table).select("profile_id").in("profile_id", profileIds);
        if (rowError) cleanupErrors.push(`${table} residue verification failed`);
        else assert.deepEqual(rows, [], `No synthetic ${table} rows may remain`);
      }
    }
    if (requestIds.length) {
      for (const [table, column, values] of [
        ["requests", "id", requestIds], ["conversations", "request_id", requestIds],
        ...(tables.has_messages && conversationIds.length ? [["messages", "conversation_id", conversationIds]] : []),
        ...(tables.has_notifications ? [["notifications", "user_id", ids]] : []),
        ...(tables.has_agreements ? [["agreements", "request_id", requestIds]] : []),
        ...(tables.has_submissions ? [["submissions", "request_id", requestIds]] : []),
      ]) {
        const { data, error } = await db.from(table).select(column).in(column, values);
        if (error) cleanupErrors.push(`${table} residue verification failed`);
        else assert.deepEqual(data, [], `No synthetic ${table} rows may remain`);
      }
      if (tables.has_submission_files) {
        const [files] = linkedQuery(`select count(*)::int as count from public.submission_files where submission_id in (select id from public.submissions where request_id in (${uuidList(requestIds)}));`);
        assert.equal(files.count, 0, "No synthetic submission files may remain");
      }
      if (tables.has_analytics) {
        // Four families (brief_published, verification_approved/rejected, block_created, report_created) carry
        // no requestId, so the requestId predicate alone would pass a leak of all of them. Match the actor key
        // too, which is how the cleanup at the delete site finds those rows.
        const actorMatch = ids.length ? ` or actor_id = any(array[${uuidList(ids)}]::uuid[])` : "";
        const [events] = linkedQuery(`select count(*)::int as count from public.analytics_events where (properties->>'requestId') in (${requestIds.map((value) => `'${value}'`).join(",")})${actorMatch};`);
        assert.equal(events.count, 0, `No synthetic analytics may remain (cleanup failures so far: ${cleanupErrors.join("; ") || "none"})`);
      }
    }
    if (tables.has_jobs) {
      const { data: jobs, error } = await db.from("jobs").select("payload");
      if (error) cleanupErrors.push("Job residue verification failed");
      else assert.equal(jobs.some((job) => ids.some((id) => JSON.stringify(job.payload).includes(id))), false, "No synthetic jobs may remain");
    }
  }
  if (correlationIds.size) {
    const { data, error } = await db.from("audit_events").select("id").in("correlation_id", [...correlationIds]);
    if (error) cleanupErrors.push("Audit residue verification failed");
    else assert.deepEqual(data, [], "No synthetic audit correlations may remain");
  }
  if (rateLimitSubjects.size) {
    const { data, error } = await db.from("rate_limits").select("subject").in("subject", [...rateLimitSubjects]);
    if (error) cleanupErrors.push("Rate-limit residue verification failed");
    else assert.deepEqual(data, [], "No synthetic rate-limit rows may remain");
  }
  await verifyStorageResidue([...objects.values()], cleanupErrors);
  assert.deepEqual(cleanupErrors, [], "Synthetic cleanup must complete without errors");
  userIds = new Set();
  objects = new Map();
  correlationIds = new Set();
  rateLimitSubjects = new Set();
}

export async function verifyStorageResidue(trackedObjects, cleanupErrors = []) {
  assert.ok(db, "Storage residue verification requires hosted opt-in");
  for (const { bucket, path } of trackedObjects) {
    assert.match(bucket, /^[a-z0-9-]+$/, "Tracked Storage bucket must be explicit");
    assert.ok(path.length > 0, "Tracked Storage path must be explicit");
    const separator = path.lastIndexOf("/");
    const prefix = separator === -1 ? "" : path.slice(0, separator + 1);
    const filename = separator === -1 ? path : path.slice(separator + 1);
    const { data, error } = await db.storage.from(bucket).list(prefix, { search: filename, limit: 10 });
    if (error) cleanupErrors.push(`Storage residue verification failed for ${bucket}/${path}`);
    else assert.equal(data.some((entry) => entry.name === filename), false, `No synthetic Storage objects may remain at ${bucket}/${path}`);
  }
}

export function hostedCase(name, run, options = {}) {
  if (typeof run !== "function") {
    const suppliedOptions = run;
    run = options;
    options = suppliedOptions;
  }
  test(name, { skip: !hostedTestsEnabled || options.skip === true }, async () => {
    try {
      await run();
    } finally {
      await cleanup();
    }
  });
}

export function finalResidueSweep() {
  test("exact synthetic marketplace residue sweep", { skip: !hostedTestsEnabled }, async () => {
    const ids = [...allUserIds];
    assert.ok(ids.length > 0, "The marketplace suite must exercise hosted fixtures");
    const requestIds = [...allRequestIds];
    const escapedPrefix = syntheticPrefix.replaceAll("\\", "\\\\").replaceAll("'", "''");
    const objectFilter = [...allObjects.values()].map(({ bucket, path }) =>
      `(bucket_id = '${bucket.replaceAll("'", "''")}' and name = '${path.replaceAll("'", "''")}')`).join(" or ") || "false";
    const [tables] = linkedQuery(`
      select to_regclass('public.briefs') is not null as has_briefs,
        to_regclass('public.brief_invites') is not null as has_brief_invites,
        to_regclass('public.blocks') is not null as has_blocks,
        to_regclass('public.requests') is not null as has_requests,
        to_regclass('public.conversations') is not null as has_conversations,
        to_regclass('public.messages') is not null as has_messages,
        to_regclass('public.agreements') is not null as has_agreements,
        to_regclass('public.submissions') is not null as has_submissions,
        to_regclass('public.submission_files') is not null as has_submission_files,
        to_regclass('public.analytics_events') is not null as has_analytics,
        to_regclass('public.notifications') is not null as has_notifications,
        to_regclass('public.privacy_exports') is not null as has_privacy_exports,
        to_regclass('public.content_takedowns') is not null as has_content_takedowns,
        to_regclass('public.moderator_message_access') is not null as has_moderator_access,
        to_regclass('public.reviews') is not null as has_reviews,
        to_regclass('public.review_versions') is not null as has_review_versions,
        to_regclass('public.review_corrections') is not null as has_review_corrections,
        to_regclass('public.moderation_cases') is not null as has_moderation_cases;
    `);
    const task8Residue = [
      tables.has_briefs ? `(select count(*)::int from public.briefs where owner_id in (select id from synthetic_ids)) as briefs,` : "",
      tables.has_brief_invites ? `(select count(*)::int from public.brief_invites where user_id in (select id from synthetic_ids) or invited_by in (select id from synthetic_ids)) as brief_invites,` : "",
      tables.has_blocks ? `(select count(*)::int from public.blocks where blocker_id in (select id from synthetic_ids) or blocked_id in (select id from synthetic_ids)) as blocks,` : "",
    ].filter(Boolean).join("\n        ");
    const collaborationResidue = [
      tables.has_requests ? `(select count(*)::int from public.requests r where r.sender_id in (select id from synthetic_ids) or r.recipient_user_id in (select id from synthetic_ids)) as requests,` : "",
      tables.has_conversations ? `(select count(*)::int from public.conversations c join public.requests r on r.id = c.request_id where r.sender_id in (select id from synthetic_ids) or r.recipient_user_id in (select id from synthetic_ids)) as conversations,` : "",
      tables.has_messages ? `(select count(*)::int from public.messages m join public.conversations c on c.id = m.conversation_id join public.requests r on r.id = c.request_id where r.sender_id in (select id from synthetic_ids) or r.recipient_user_id in (select id from synthetic_ids)) as messages,` : "",
      tables.has_notifications ? `(select count(*)::int from public.notifications where user_id in (select id from synthetic_ids)) as notifications,` : "",
    ].filter(Boolean).join("\n        ");
    const agreementResidue = [
      requestIds.length && tables.has_agreements ? `(select count(*)::int from public.agreements where request_id in (${uuidList(requestIds)})) as agreements,` : "",
      requestIds.length && tables.has_submissions ? `(select count(*)::int from public.submissions where request_id in (${uuidList(requestIds)})) as submissions,` : "",
      requestIds.length && tables.has_submission_files ? `(select count(*)::int from public.submission_files where submission_id in (select id from public.submissions where request_id in (${uuidList(requestIds)}))) as submission_files,` : "",
      // Not guarded by requestIds.length: brief_published, verification_*, block_created and report_created
      // carry no requestId, and the delete site finds them by actor. Because auth.users is deleted after this,
      // a missed row survives as a NULL-actor row that the pre/post census cannot attribute, so the counter
      // must be able to see it while the actor key is still intact. The two halves need different casts:
      // properties->>'requestId' is text (jsonb ->> always is), so its array must be text[] — casting it to
      // uuid[] raises 42883 operator does not exist: text = uuid, which is what voided full gate r3 — while
      // actor_id is genuinely uuid. array[]::text[] and array[]::uuid[] are both valid empty arrays.
      tables.has_analytics ? `(select count(*)::int from public.analytics_events where (properties->>'requestId') = any(array[${requestIds.length ? uuidList(requestIds) : ""}]::text[]) or actor_id in (select id from synthetic_ids)) as analytics_residue,` : "",
    ].filter(Boolean).join("\n        ");
    // Task 11A's own three tables: purgePrivacy deletes them per case, and without a count here an
    // incomplete privacy purge would leave rows in the shared hosted DB that nothing asserted on.
    const privacyResidue = [
      tables.has_privacy_exports ? `(select count(*)::int from public.privacy_exports where user_id in (select id from synthetic_ids)) as privacy_exports,` : "",
      tables.has_content_takedowns ? `(select count(*)::int from public.content_takedowns t where t.created_by in (select id from synthetic_ids) or t.restored_by in (select id from synthetic_ids) or (t.subject_type = 'profile' and t.subject_id in (select p.id from public.talent_profiles p where p.user_id in (select id from synthetic_ids)))) as content_takedowns,` : "",
      tables.has_moderator_access ? `(select count(*)::int from public.moderator_message_access where moderator_id in (select id from synthetic_ids) or created_by in (select id from synthetic_ids)) as moderator_message_access,` : "",
    ].filter(Boolean).join("\n        ");
    // Task 11's review and case tables are not covered by the shared cleanup: reviews and
    // corrections restrict on marketplace_users, and moderation_cases.reporter_id is set null,
    // so a case can outlive the member who filed it without anything asserting on it.
    const trustResidue = [
      tables.has_reviews ? `(select count(*)::int from public.reviews where author_id in (select id from synthetic_ids) or subject_user_id in (select id from synthetic_ids)) as reviews,` : "",
      tables.has_review_versions ? `(select count(*)::int from public.review_versions v where v.review_id in (select id from public.reviews where author_id in (select id from synthetic_ids) or subject_user_id in (select id from synthetic_ids))) as review_versions,` : "",
      tables.has_review_corrections ? `(select count(*)::int from public.review_corrections c where c.requested_by in (select id from synthetic_ids) or c.reviewed_by in (select id from synthetic_ids) or c.review_id in (select id from public.reviews where author_id in (select id from synthetic_ids) or subject_user_id in (select id from synthetic_ids))) as review_corrections,` : "",
      tables.has_moderation_cases ? `(select count(*)::int from public.moderation_cases m where m.reporter_id in (select id from synthetic_ids) or m.reviewed_by in (select id from synthetic_ids) or (m.subject_type = 'profile' and m.subject_id in (select p.id from public.talent_profiles p where p.user_id in (select id from synthetic_ids))) or (m.subject_type = 'request' and m.subject_id in (${requestIds.length ? `select unnest(array[${uuidList(requestIds)}])` : "select null::uuid where false"}))) as moderation_cases,` : "",
    ].filter(Boolean).join("\n        ");
    const [counts] = linkedQuery(`
      with synthetic_ids(id) as (select unnest(array[${uuidList(ids)}]::uuid[]))
      select
        (select count(*)::int from auth.users where email like '${escapedPrefix}%') as auth_users,
        (select count(*)::int from auth.sessions where user_id in (select id from synthetic_ids)) as auth_sessions,
        (select count(*)::int from public.marketplace_users where id in (select id from synthetic_ids)) as memberships,
        (select count(*)::int from public.talent_profiles where user_id in (select id from synthetic_ids)) as profiles,
        (select count(*)::int from public.profile_roles r join public.talent_profiles p on p.id = r.profile_id where p.user_id in (select id from synthetic_ids)) as profile_roles,
        (select count(*)::int from public.profile_skills s join public.talent_profiles p on p.id = s.profile_id where p.user_id in (select id from synthetic_ids)) as profile_skills,
        (select count(*)::int from public.portfolio_items i join public.talent_profiles p on p.id = i.profile_id where p.user_id in (select id from synthetic_ids)) as portfolio_items,
        (select count(*)::int from public.verification_cases where user_id in (select id from synthetic_ids)) as verification_cases,
        (select count(*)::int from public.media_upload_grants where user_id in (select id from synthetic_ids)) as upload_grants,
        ${task8Residue}
        ${collaborationResidue}
        ${agreementResidue}
        ${privacyResidue}
        ${trustResidue}
        (select count(*)::int from public.idempotency_keys where actor_id in (select id from synthetic_ids)) as idempotency_keys,
        (select count(*)::int from public.audit_events where actor_id in (select id from synthetic_ids) or correlation_id in (${[...correlationIds].map((id) => `'${id}'`).join(",") || "''"})) as audit_events,
        (select count(*)::int from public.rate_limits where subject in (${[...allUserIds].map((id) => `'user:${id}'`).join(",")})) as rate_limits,
        (select count(*)::int from public.jobs where payload::text ~ ('(${ids.join("|")})')) as jobs,
        (select count(*)::int from public.jobs j where j.type = 'notification' and not exists
          (select 1 from public.marketplace_users u where u.id::text = j.payload->>'userId')) as orphan_notification_jobs,
        (select count(*)::int from public.analytics_events where actor_id in (select id from synthetic_ids)) as analytics_events,
        (select count(*)::int from storage.objects where (${objectFilter}) or ${ids.map((id) => `name like '${id}/%'`).join(" or ")}) as storage_objects;
    `);
    console.log(`synthetic residue counts: ${JSON.stringify(counts)}`);
    assert.ok(Object.values(counts).every((count) => count === 0), `Exact synthetic residue must be zero: ${JSON.stringify(counts)}`);
  });
}
