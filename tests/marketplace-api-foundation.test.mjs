import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { actionQuery, isTransientLinkedQueryFailure, isTransientListingFailure, retryListing } from "./marketplace-test-helpers.mjs";

const base = process.env.MARKETPLACE_FUNCTIONS_URL ?? "http://127.0.0.1:54321/functions/v1/marketplace";
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? "http://127.0.0.1:54321";
const approvedHostedSupabaseUrl = "https://vqftiupivwnqurdztxzi.supabase.co";
const approvedHostedFunctionsUrl = `${approvedHostedSupabaseUrl}/functions/v1/marketplace`;
const hostname = new URL(supabaseUrl).hostname;
const functionsHostname = new URL(base).hostname;
const localHostnames = ["localhost", "127.0.0.1", "[::1]"];
const isLocalSupabase = localHostnames.includes(hostname);
const isLocalFunctions = localHostnames.includes(functionsHostname);

if (!isLocalSupabase && supabaseUrl !== approvedHostedSupabaseUrl) {
  throw new Error("Refusing database access: only the approved development URL is allowed");
}
if (!isLocalFunctions && base !== approvedHostedFunctionsUrl) {
  throw new Error("Refusing function access: only the approved development URL is allowed");
}
if (isLocalSupabase !== isLocalFunctions) {
  throw new Error("Refusing mixed local and hosted test targets");
}

const hostedTestsEnabled = supabaseUrl === approvedHostedSupabaseUrl &&
  base === approvedHostedFunctionsUrl && process.env.MARKETPLACE_HOSTED_DB_TESTS === "true";
const runtimeTestsEnabled = hostedTestsEnabled || (isLocalSupabase && isLocalFunctions);
const hostedTestOptions = { skip: !hostedTestsEnabled };
const runtimeTestOptions = { skip: !runtimeTestsEnabled };
const runtimeTest = (name, run) => test(name, runtimeTestOptions, run);
const hostedTest = (name, run) => test(name, hostedTestOptions, run);
const authOptions = { auth: { persistSession: false, autoRefreshToken: false } };
const service = runtimeTestsEnabled && process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY, authOptions)
  : null;
const anonymous = runtimeTestsEnabled && process.env.VITE_SUPABASE_ANON_KEY
  ? createClient(supabaseUrl, process.env.VITE_SUPABASE_ANON_KEY, authOptions)
  : null;
const projectRef = "vqftiupivwnqurdztxzi";
const supabaseCli = fileURLToPath(new URL("../node_modules/supabase/dist/supabase.js", import.meta.url));
const denoCli = fileURLToPath(new URL("../node_modules/deno/bin.cjs", import.meta.url));
const runId = randomUUID();
const syntheticPrefix = `task4-foundation-${runId}-`;
const rateLimitSubject = `test:${runId}`;

function linkedQuery(sql) {
  assert.ok(
    supabaseUrl === approvedHostedSupabaseUrl && base === approvedHostedFunctionsUrl &&
      process.env.MARKETPLACE_HOSTED_DB_TESTS === "true",
    "Linked SQL requires both approved hosted URLs and explicit opt-in",
  );
  const result = spawnSync(process.execPath, [
    supabaseCli, "db", "query", "--linked", "--project-ref", projectRef,
    "--output", "json", sql,
  ], { encoding: "utf8", env: process.env });
  assert.equal(result.status, 0, `linked SQL failed: ${result.stderr}`);
  const stdout = result.stdout.trim();
  if (!stdout) return [];
  const parsed = JSON.parse(stdout);
  return Array.isArray(parsed) ? parsed : [parsed];
}

const denoEnv = {
  ...process.env,
  SUPABASE_URL: "http://127.0.0.1:54321",
  VITE_SUPABASE_URL: "http://127.0.0.1:54321",
  SUPABASE_ANON_KEY: "synthetic-anon-key",
  VITE_SUPABASE_ANON_KEY: "synthetic-anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
};

function denoCheck(source) {
  const result = spawnSync(process.execPath, [denoCli, "eval", source], {
    encoding: "utf8",
    env: denoEnv,
  });
  assert.equal(result.status, 0, `Deno check failed: ${result.stderr}\n${result.stdout}`);
}

async function listSyntheticUsers(cleanupErrors) {
  const users = [];
  for (let page = 1; ; page += 1) {
    const { data, error } = await service.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) {
      cleanupErrors.push(`list synthetic users page ${page}: ${error.message}`);
      return [];
    }
    users.push(...data.users.filter((user) => user.email?.startsWith(syntheticPrefix)));
    // Auth pagination metadata is unreliable; a short page is the stopping condition.
    if (data.users.length < 1000) return users;
  }
}

async function assertNoResidue(cleanupErrors) {
  const remainingUsers = await listSyntheticUsers(cleanupErrors);
  assert.deepEqual(remainingUsers, [], "no synthetic Auth users may remain");

  for (const [table, column, pattern] of [
    ["rate_limits", "subject", `${rateLimitSubject}%`],
    ["jobs", "dedupe_key", `${syntheticPrefix}%`],
    ["analytics_events", "name", `${syntheticPrefix}%`],
    ["audit_events", "correlation_id", `${syntheticPrefix}%`],
  ]) {
    const { data, error } = await service.from(table).select(column).like(column, pattern);
    if (error) cleanupErrors.push(`verify ${table} residue: ${error.message}`);
    else if (data.length) cleanupErrors.push(`${table} left ${data.length} synthetic rows`);
  }
  assert.deepEqual(cleanupErrors, [], "synthetic cleanup must be complete");
}

test("hosted SQL, runtime, rate-limit, and database tests skip without explicit opt-in", () => {
  const childEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    VITE_SUPABASE_URL: approvedHostedSupabaseUrl,
    MARKETPLACE_FUNCTIONS_URL: approvedHostedFunctionsUrl,
    MARKETPLACE_HOSTED_DB_TESTS: "false",
    SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key",
    VITE_SUPABASE_ANON_KEY: "synthetic-anon-key",
  };
  for (const [file, pattern] of [
    ["marketplace-api-foundation.test.mjs", "unknown actions|session requires|malformed bearer|allowed origin|unapproved origins|correlation IDs|rate limiting increments|preflight permits|hosted operational|hosted session"],
    ["marketplace-db.test.mjs", "core marketplace|hosted runtime"],
    ["marketplace-health.test.mjs", "marketplace health"],
  ]) {
    const result = spawnSync(process.execPath, [
      "--test", `--test-name-pattern=${pattern}`, fileURLToPath(new URL(`./${file}`, import.meta.url)),
    ], { encoding: "utf8", env: childEnv });
    assert.equal(result.status, 0, `${file} must skip safely without opt-in: ${result.stderr}\n${result.stdout}`);
    assert.doesNotMatch(result.stdout, /not ok|Refusing hosted/);
    assert.match(result.stdout, /# SKIP/);
  }
});

runtimeTest("unknown actions return a safe 400", async () => {
  const response = await fetch(`${base}?action=does.not.exist`);
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "unknown_action");
  assert.equal(body.correlationId, response.headers.get("x-correlation-id"));
  assert.equal(response.headers.get("cache-control"), "no-store");
});

runtimeTest("session requires a bearer token", async () => {
  const response = await fetch(`${base}?action=session`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, "unauthorized");
});

runtimeTest("malformed bearer credentials fail closed without reflection", async () => {
  for (const authorization of ["Basic private-user@example.com", "Bearer", "Bearer not-a-jwt", "Bearer a.b.c"]) {
    const response = await fetch(`${base}?action=session`, { headers: { Authorization: authorization } });
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error.code, "unauthorized");
    assert.doesNotMatch(JSON.stringify(body), /private-user|not-a-jwt|a\.b\.c|token|sql/i);
  }
});

runtimeTest("allowed origin receives CORS headers", async () => {
  const origin = "http://127.0.0.1:5173";
  const response = await fetch(`${base}?action=health`, { headers: { Origin: origin } });
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.match(response.headers.get("vary") ?? "", /(?:^|,\s*)Origin(?:,|$)/);
  assert.equal(response.headers.get("access-control-allow-headers"), "Authorization,Content-Type,Idempotency-Key,X-Correlation-ID");
});

runtimeTest("unapproved origins receive no CORS permission", async () => {
  const response = await fetch(`${base}?action=health`, { headers: { Origin: "https://unapproved.example" } });
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

runtimeTest("correlation IDs accept UUIDv4 and never reflect arbitrary text", async () => {
  const id = crypto.randomUUID();
  const response = await fetch(`${base}?action=health`, { headers: { "X-Correlation-ID": id } });
  assert.equal(response.headers.get("x-correlation-id"), id);
  assert.equal((await response.json()).correlationId, undefined);

  for (const unsafe of ["private-user@example.com", "00000000-0000-1000-8000-000000000000", `x${id.slice(1)}`]) {
    const rejected = await fetch(`${base}?action=health`, { headers: { "X-Correlation-ID": unsafe } });
    assert.match(rejected.headers.get("x-correlation-id") ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(rejected.headers.get("x-correlation-id"), unsafe);
  }
});

runtimeTest("rate limiting increments atomically and rejects requests over the limit", async () => {
  assert.ok(service, "runtime rate-limit coverage requires a service-role client");
  const subject = `test:${crypto.randomUUID()}`;
  const args = { p_subject: subject, p_action: "foundation-test", p_limit: 1, p_window_seconds: 60 };
  try {
    assert.equal((await service.rpc("marketplace_rate_limit_check", args)).error, null);
    const second = await service.rpc("marketplace_rate_limit_check", args);
    assert.match(second.error?.message ?? "", /^rate_limited:/);

    const concurrentSubject = `${subject}:concurrent`;
    const results = await Promise.all(Array.from({ length: 20 }, () => service.rpc("marketplace_rate_limit_check", {
      ...args, p_subject: concurrentSubject, p_limit: 5,
    })));
    assert.equal(results.filter(({ error }) => error === null).length, 5);
    assert.equal(results.filter(({ error }) => error?.message.startsWith("rate_limited:")).length, 15);
  } finally {
    const { error } = await service.from("rate_limits").delete().like("subject", `${subject}%`);
    assert.equal(error, null);
    const { data, error: residueError } = await service.from("rate_limits").select("subject").like("subject", `${subject}%`);
    assert.equal(residueError, null);
    assert.deepEqual(data, []);
  }
});

runtimeTest("preflight permits idempotency, authorization, and correlation headers", async () => {
  const response = await fetch(base, {
    method: "OPTIONS",
    headers: {
      Origin: "http://127.0.0.1:5173",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type,idempotency-key,x-correlation-id",
    },
  });
  assert.equal(response.status, 204);
  assert.match(response.headers.get("access-control-allow-headers") ?? "", /Idempotency-Key/);
  assert.match(response.headers.get("access-control-allow-headers") ?? "", /X-Correlation-ID/);
});

test("query strings built from an action keep every parameter and value shape", () => {
  const briefId = "9b1c4e7a-2d5f-4a8b-9c3e-6f0d1e2b3a4c";
  const single = actionQuery("session.get");
  assert.equal(single, "action=session.get", "An action without parameters must emit only the action key");
  const multiple = actionQuery(`message.list&request_id=${briefId}&visibility=invite_only&page=2`);
  const pairs = [...new URLSearchParams(multiple).entries()];
  assert.deepEqual(pairs, [
    ["action", "message.list"],
    ["request_id", briefId],
    ["visibility", "invite_only"],
    ["page", "2"],
  ], "Every extra parameter must survive the rebuild in order, with hyphenated ids and underscore values intact");
  assert.doesNotMatch(multiple, /%257C|%20|\+/, "Re-encoding an already-encoded separator would corrupt the query");
});

test("a trailing action key is refused instead of retargeting the request", () => {
  assert.throws(
    () => actionQuery("profile.list&action=privacy.purge"),
    /action=/,
    "A later action key would silently replace the called action, so the builder must refuse it",
  );
});

test("shared JSON parsing enforces the 64 KiB boundary and safe validation errors", () => {
  denoCheck(`
    import assert from "node:assert/strict";
    import { z } from "npm:zod@3.25.76";
    import { readJson, errorResponse } from "./supabase/functions/marketplace/_shared/http.ts";
    import { MarketplaceError } from "./marketplace/domain/errors.ts";
    const schema = z.object({ value: z.string() });
    const encoder = new TextEncoder();
    const exact = JSON.stringify({ value: "x".repeat(65524) });
    assert.equal(encoder.encode(exact).length, 65536);
    assert.equal((await readJson(new Request("http://localhost", { method: "POST", body: exact }), schema)).value.length, 65524);
    const unicodeExact = JSON.stringify({ value: "é".repeat(32762) });
    assert.equal(encoder.encode(unicodeExact).length, 65536);
    assert.equal((await readJson(new Request("http://localhost", { method: "POST", body: unicodeExact }), schema)).value, "é".repeat(32762));
    assert.equal(await readJson(new Request("http://localhost", { method: "POST" }), schema.nullable()), null);
    let pulls = 0;
    let cancelled = false;
    const chunks = [encoder.encode(exact), Uint8Array.of(32), encoder.encode("must not be consumed")];
    const oversizedStream = new ReadableStream({
      pull(controller) {
        const index = pulls++;
        controller.enqueue(chunks[index]);
        if (index === chunks.length - 1) controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await assert.rejects(
      readJson(new Request("http://localhost", { method: "POST", body: oversizedStream, duplex: "half" }), schema),
      (error) => error instanceof MarketplaceError && error.status === 413 && error.code === "payload_too_large",
    );
    assert.equal(cancelled, true, "oversized bodies must cancel their source immediately");
    assert.equal(pulls, 2, "the chunk after the size violation must not be consumed");
    await assert.rejects(
      readJson(new Request("http://localhost", { method: "POST", body: exact + " " }), schema),
      (error) => error instanceof MarketplaceError && error.status === 413 && error.code === "payload_too_large",
    );
    await assert.rejects(
      readJson(new Request("http://localhost", { method: "POST", body: "{private-user@example.com" }), schema),
      (error) => error.status === 422 && error.code === "validation_failed",
    );
    const internal = errorResponse(new Error("SQL secret private-user@example.com"), new Request("http://localhost"));
    assert.equal(internal.status, 500);
    const body = await internal.json();
    assert.equal(body.error.code, "internal_error");
    assert.doesNotMatch(JSON.stringify(body), /SQL|secret|private-user|example/i);
  `);
});

test("mutation and revocation helpers map failures without leaking internals", () => {
  denoCheck(`
    import assert from "node:assert/strict";
    import { MarketplaceError } from "./marketplace/domain/errors.ts";
    import { transactionalMutation } from "./supabase/functions/marketplace/_shared/mutations.ts";
    import { requireUnrevokedSession } from "./supabase/functions/marketplace/_shared/auth.ts";
    import { audit } from "./supabase/functions/marketplace/_shared/audit.ts";
    const request = new Request("http://localhost", { headers: { "Idempotency-Key": "synthetic-key-123" } });
    for (const [databaseError, status, code] of [
      [{ code: "P0001", message: "forbidden: private-user@example.com SELECT secret" }, 403, "forbidden"],
      [{ code: "23505", message: "duplicate key secret" }, 409, "conflict"],
      [{ code: "XX000", message: "SQL internal private-user@example.com" }, 500, "database_error"],
    ]) {
      const db = { rpc: async () => ({ data: null, error: databaseError }) };
      await assert.rejects(
        transactionalMutation(request, "11111111-1111-4111-8111-111111111111", "marketplace_access_request", {}, db),
        (error) => {
          assert.ok(error instanceof MarketplaceError);
          assert.equal(error.status, status);
          assert.equal(error.code, code);
          assert.doesNotMatch(error.message, /private-user|example|secret|SELECT|SQL/i);
          return true;
        },
      );
    }
    const calls = [];
    const revokedDb = { rpc: async (name, args) => { calls.push([name, args]); return { data: false, error: null }; } };
    await assert.rejects(
      requireUnrevokedSession(revokedDb, "11111111-1111-4111-8111-111111111111", "malformed", "2026-01-01T00:00:00Z"),
      (error) => error.status === 401 && error.code === "session_revoked",
    );
    assert.deepEqual(calls, []);
    const token = "header." + btoa(JSON.stringify({ session_id: "22222222-2222-4222-8222-222222222222" })) + ".signature";
    await assert.rejects(
      requireUnrevokedSession(revokedDb, "11111111-1111-4111-8111-111111111111", token, "2026-01-01T00:00:00Z"),
      (error) => error.status === 401 && error.code === "session_revoked",
    );
    assert.equal(calls[0][0], "marketplace_session_is_unrevoked");
    assert.equal(calls[0][1].p_session_id, "22222222-2222-4222-8222-222222222222");
    await assert.rejects(
      requireUnrevokedSession(revokedDb, "11111111-1111-4111-8111-111111111111", token, null),
      (error) => error.status === 401 && error.code === "session_revoked",
    );
    assert.equal(calls.length, 2, "session existence must be checked without a membership revocation timestamp");
    assert.equal(calls[1][1].p_sessions_revoked_at, null);
    let inserted;
    const opaqueId = "11111111-1111-4111-8111-111111111111";
    await audit({ from: () => ({ insert: async (row) => { inserted = row; return { error: null }; } }) },
      opaqueId, "synthetic.action", "test", "subject", {
        safeCount: 1, count: 0, status: "pending", previousStatus: null, profileId: opaqueId,
        briefId: "not-a-uuid", version: { value: 1 }, sizeBytes: Number.NaN,
        nested: { email: "nested-private@example.com" }, items: ["private"],
        email: "private-user@example.com", password: "private", phone: "+1-555-0100",
        authorization: "Bearer private", token: "private", accessToken: "private",
        body: "private", path: "private/path", filename: "private.jpg", title: "Private title",
        note: "Private note", bio: "Private bio", reason: "Private reason", message: "Private message",
        description: "Private description", terms: "Private terms", unlisted: "Private value",
      });
    assert.deepEqual(inserted.metadata, {
      safeCount: 1, count: 0, status: "pending", previousStatus: null, profileId: opaqueId,
    });
    assert.equal(inserted.subject_id, "subject", "non-storage subjects must remain unchanged");
    const leakPattern = /private|example|\\b555\\b|Bearer/i;
    assert.doesNotMatch(JSON.stringify(inserted), leakPattern);
    assert.match('{"phone":"+1-555-0100"}', leakPattern, "the redaction guard must still catch the phone fixture");
    assert.doesNotMatch('{"correlation_id":"709ee312-6870-4555-9a47-4e669c506888"}', leakPattern, "a random correlation id must not trip the guard");
    assert.match(inserted.correlation_id, /^[0-9a-f-]{36}$/);
    let storageInserted;
    await audit({ from: () => ({ insert: async (row) => { storageInserted = row; return { error: null }; } }) },
      opaqueId, "synthetic.storage", "storage_object",
      "private-media/22222222-2222-4222-8222-222222222222/private-file.jpg",
      { safeCount: 1, path: "private-media/22222222-2222-4222-8222-222222222222/private-file.jpg" });
    assert.equal(storageInserted.subject_id, "ec40c8eec12f4445f143be396b3dab4939fe903467af1b96d4396624002ba1c2");
    assert.deepEqual(storageInserted.metadata, { safeCount: 1 });
    assert.doesNotMatch(JSON.stringify(storageInserted), /private-media|private-file|22222222-2222-4222-8222-222222222222/);
  `);
});

test("rate-limit helper selects safe subjects and preserves RPC failures", () => {
  denoCheck(`
    import assert from "node:assert/strict";
    import { MarketplaceError } from "./marketplace/domain/errors.ts";
    import { enforceRateLimit } from "./supabase/functions/marketplace/_shared/rate-limit.ts";
    const calls = [];
    const db = { rpc: async (name, args) => { calls.push([name, args]); return { data: true, error: null }; } };
    const actorId = "11111111-1111-4111-8111-111111111111";
    const request = new Request("http://localhost", {
      headers: { "x-forwarded-for": "198.51.100.7, 10.0.0.1", "x-real-ip": "203.0.113.9" },
    });
    Deno.env.delete("MARKETPLACE_RATE_LIMIT_SALT");
    await enforceRateLimit(request, actorId, "synthetic.action", 5, undefined, db);
    assert.deepEqual(calls, [[
      "marketplace_rate_limit_check",
      { p_subject: "user:11111111-1111-4111-8111-111111111111", p_action: "synthetic.action", p_limit: 5, p_window_seconds: 60 },
    ]]);
    await assert.rejects(
      enforceRateLimit(request, null, "synthetic.action", 5, undefined, db),
      (error) => error instanceof MarketplaceError && error.status === 500 && error.code === "configuration_error",
    );
    assert.equal(calls.length, 1, "missing public salt must fail before the RPC");
    Deno.env.set("MARKETPLACE_RATE_LIMIT_SALT", "test-salt");
    await enforceRateLimit(request, null, "synthetic.action", 3, 120, db);
    assert.deepEqual(calls[1], [
      "marketplace_rate_limit_check",
      { p_subject: "public:b2ad393b3b9e593b701b24276a2b3ef50dc25e373924a90c015347d40e02e063", p_action: "synthetic.action", p_limit: 3, p_window_seconds: 120 },
    ]);
    const limitedDb = { rpc: async () => ({ data: null, error: { code: "P0001", message: "rate_limited:private details" } }) };
    await assert.rejects(
      enforceRateLimit(request, actorId, "synthetic.action", 5, 60, limitedDb),
      (error) => error instanceof MarketplaceError && error.status === 429 && error.code === "rate_limited" &&
        !error.message.includes("private details"),
    );
    const unexpected = { code: "XX000", message: "unexpected private database failure" };
    await assert.rejects(
      enforceRateLimit(request, actorId, "synthetic.action", 5, 60, { rpc: async () => ({ data: null, error: unexpected }) }),
      (error) => error === unexpected,
    );
  `);
});

hostedTest("hosted operational schema, indexes, ACLs, and session helper are service-only", () => {
  const [schema] = linkedQuery(`
    select
      (select count(*) from pg_catalog.pg_tables where schemaname = 'public' and tablename in ('analytics_events','jobs')) as operational_tables,
      (select count(*) from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname in ('audit_subject_idx','analytics_name_idx','jobs_claim_idx') and c.relkind = 'i') as expected_indexes,
      (select count(*) from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname in ('analytics_events','jobs') and c.relrowsecurity) as rls_tables,
      (select count(*) from pg_catalog.pg_policies where schemaname = 'public' and tablename in ('analytics_events','jobs')) as client_policies,
      (select count(*) from pg_catalog.pg_policies where schemaname = 'auth') as auth_policies,
      (select count(*) from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'marketplace_session_is_unrevoked' and p.prosecdef
          and p.proconfig @> array['search_path=pg_catalog']) as safe_helpers,
      (select count(*) from (values ('anon'),('authenticated')) roles(grantee)
        cross join lateral (select p.oid from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'marketplace_session_is_unrevoked') helper
        where helper.oid is not null and pg_catalog.has_function_privilege(roles.grantee, helper.oid, 'EXECUTE')) as client_helper_grants,
      (select count(*) from (values ('service_role')) roles(grantee)
        cross join lateral (select p.oid from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'marketplace_session_is_unrevoked') helper
        where helper.oid is not null and pg_catalog.has_function_privilege(roles.grantee, helper.oid, 'EXECUTE')) as service_helper_grants,
      (select count(*) from information_schema.role_table_grants
        where table_schema = 'public' and table_name in ('analytics_events','jobs')
          and grantee in ('anon','authenticated')) as client_table_grants;
  `);
  assert.deepEqual(schema, {
    operational_tables: 2,
    expected_indexes: 3,
    rls_tables: 2,
    client_policies: 0,
    auth_policies: 0,
    safe_helpers: 1,
    client_helper_grants: 0,
    service_helper_grants: 1,
    client_table_grants: 0,
  });
});

hostedTest("hosted session revocation, client denials, and synthetic Auth lifecycle", async () => {
  assert.ok(service && anonymous, "hosted runtime coverage requires service-role and anon clients");
  assert.ok(process.env.VITE_SUPABASE_ANON_KEY, "hosted runtime coverage requires the anon key");
  const userIds = new Set();
  const email = `${syntheticPrefix}member@example.invalid`;
  const password = `Task4!${randomBytes(24).toString("base64url")}`;
  let client;
  let sessionId;

  try {
    const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
    assert.equal(error, null);
    userIds.add(data.user.id);
    client = createClient(supabaseUrl, process.env.VITE_SUPABASE_ANON_KEY, authOptions);
    const signIn = await client.auth.signInWithPassword({ email, password });
    assert.equal(signIn.error, null);
    let token = signIn.data.session.access_token;
    sessionId = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).session_id;
    assert.match(sessionId ?? "", /^[0-9a-f-]{36}$/);
    const userId = data.user.id;
    const [session] = linkedQuery(`select created_at from auth.sessions where id = '${sessionId}'::uuid and user_id = '${userId}'::uuid;`);
    assert.ok(session?.created_at, "synthetic Auth session must exist in SQL");

    const helperArgs = { p_user_id: userId, p_session_id: sessionId };
    for (const [revokedAt, expected] of [
      [null, true],
      ["1970-01-01T00:00:00Z", true],
      [session.created_at, false],
      ["2999-01-01T00:00:00Z", false],
    ]) {
      const result = await service.rpc("marketplace_session_is_unrevoked", { ...helperArgs, p_sessions_revoked_at: revokedAt });
      assert.equal(result.error, null);
      assert.equal(result.data, expected, `helper result for revocation ${revokedAt}`);
    }
    for (const args of [
      { ...helperArgs, p_user_id: randomUUID(), p_sessions_revoked_at: null },
      { ...helperArgs, p_session_id: randomUUID(), p_sessions_revoked_at: null },
    ]) {
      const result = await service.rpc("marketplace_session_is_unrevoked", args);
      assert.equal(result.error, null);
      assert.equal(result.data, false);
    }

    for (const caller of [anonymous, client]) {
      const denied = await caller.rpc("marketplace_session_is_unrevoked", { ...helperArgs, p_sessions_revoked_at: null });
      assert.equal(denied.error?.code, "42501", "client roles cannot execute the session helper");
      for (const table of ["analytics_events", "jobs"]) {
        const read = await caller.from(table).select("*").limit(1);
        assert.equal(read.error?.code, "42501", `${caller === anonymous ? "anon" : "authenticated"} cannot read ${table}`);
        const insert = await caller.from(table).insert(table === "jobs"
          ? { type: "notification", payload: {}, dedupe_key: `${syntheticPrefix}denied` }
          : { name: `${syntheticPrefix}denied` });
        assert.equal(insert.error?.code, "42501", `${caller === anonymous ? "anon" : "authenticated"} cannot insert into ${table}`);
        const update = await caller.from(table).update(table === "jobs" ? { status: "done" } : { name: "denied" }).eq("id", -1);
        assert.equal(update.error?.code, "42501");
        const remove = await caller.from(table).delete().eq("id", -1);
        assert.equal(remove.error?.code, "42501");
      }
    }

    const authSchemaResponse = await fetch(`${supabaseUrl}/rest/v1/auth/sessions`, {
      headers: { apikey: process.env.VITE_SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
    });
    assert.equal(authSchemaResponse.ok, false, "Auth schema rows must not be exposed through Data API");
    assert.doesNotMatch(await authSchemaResponse.text(), new RegExp(sessionId));

    const valid = await fetch(`${base}?action=session`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(valid.status, 200);
    assert.equal((await valid.json()).user.id, userId);

    const initialClaims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    assert.ok(initialClaims.exp * 1000 > Date.now() + 30_000, "sign-out regression must use an unexpired access token");
    const { error: signOutError } = await client.auth.signOut({ scope: "local" });
    assert.equal(signOutError, null);
    const afterSignOut = await fetch(`${base}?action=session`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(afterSignOut.status, 401, "a signed-out session token must fail even before JWT expiry");
    const afterSignOutBody = await afterSignOut.json();
    assert.equal(afterSignOutBody.error.code, "unauthorized");
    assert.doesNotMatch(JSON.stringify(afterSignOutBody), /sessionId|token|email|sql|auth\.sessions/i);

    const secondSignIn = await client.auth.signInWithPassword({ email, password });
    assert.equal(secondSignIn.error, null);
    token = secondSignIn.data.session.access_token;
    sessionId = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).session_id;
    assert.match(sessionId ?? "", /^[0-9a-f-]{36}$/);
    assert.notEqual(sessionId, initialClaims.session_id, "sign-in again must create a fresh session");
    const [freshSession] = linkedQuery(`
      select greatest(now(), created_at + interval '1 millisecond') as revoked_at
      from auth.sessions where id = '${sessionId}'::uuid and user_id = '${userId}'::uuid;
    `);
    assert.ok(freshSession?.revoked_at, "fresh Auth session must exist before revocation");

    const { error: revokeError } = await service.from("marketplace_users").update({ sessions_revoked_at: freshSession.revoked_at }).eq("id", userId);
    assert.equal(revokeError, null);
    const revoked = await fetch(`${base}?action=session`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(revoked.status, 401);
    const revokedBody = await revoked.json();
    assert.equal(revokedBody.error.code, "session_revoked");
    assert.doesNotMatch(JSON.stringify(revokedBody), /sessionId|token|email|sql|auth\.sessions/i);

    const { error: clearError } = await service.from("marketplace_users").update({ sessions_revoked_at: null }).eq("id", userId);
    assert.equal(clearError, null);
    const restored = await fetch(`${base}?action=session`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(restored.status, 200);
  } finally {
    const cleanupErrors = [];
    for (const user of await listSyntheticUsers(cleanupErrors)) userIds.add(user.id);
    for (const id of userIds) {
      const { error } = await service.from("audit_events").delete().eq("subject_type", "marketplace_user").eq("subject_id", id);
      if (error) cleanupErrors.push(`delete synthetic audit events: ${error.message}`);
      const { error: deleteError } = await service.auth.admin.deleteUser(id);
      if (deleteError) cleanupErrors.push(`delete synthetic Auth user: ${deleteError.message}`);
    }
    await assertNoResidue(cleanupErrors);
    if (userIds.size) {
      const [residue] = linkedQuery(`select count(*)::int as count from auth.sessions where user_id in (${[...userIds].map((id) => `'${id}'::uuid`).join(",")});`);
      assert.equal(residue.count, 0, "Auth session cascade must leave zero rows");
      await client?.auth.signOut();
    }
  }
});

test("linked SQL retries only CLI platform envelopes and never a Postgres error", () => {
  const classified = (text) => isTransientLinkedQueryFailure({ status: 1, stderr: text, stdout: "" }, 1);
  for (const wording of [
    "upstream connect error or disconnect/reset before headers",
    "login role status 502: bad gateway",
    "failed to initialise login role: request timed out",
    "connection termination",
  ]) assert.equal(classified(wording), true, `transport wording must retry: ${wording}`);
  for (const envelope of [
    'Initialising login role... unexpected status 500: {"message":"Failed to check user auth status"}',
    'Initialising login role... unexpected status 500: {"message":"Failed to run sql query","errorEventId":"934c99ec26174b968d106adebdb6a05a"} Try rerunning the command with --debug to troubleshoot the error.',
    'Initialising login role... unexpected status 524: <!DOCTYPE html> <!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->',
  ]) assert.equal(classified(envelope), true, `management-api envelope must retry: ${envelope.slice(0, 52)}`);
  for (const real of [
    'error: duplicate key value violates unique constraint "submissions_pkey" (SQLSTATE 23505)',
    'error: relation "public.nope" does not exist (SQLSTATE 42P01)',
    'error: cannot cast type text to uuid (SQLSTATE 42883)',
  ]) assert.equal(classified(real), false, `Postgres error must fail on attempt one: ${real.slice(0, 44)}`);
  assert.equal(
    isTransientLinkedQueryFailure({ status: 1, stderr: "upstream connect error", stdout: "" }, 3),
    false,
    "the retry loop must still stop at attempt three",
  );
});

// t6-suite7.log:223 lost an assertion to `Storage listing failed for deliverables-private` raised by the
// same 524 window, and the Auth listing shares that shape. The cleanup reads are the only place the suite
// talks to the edge without going through fetchWithGatewayRetry, so they need the same boundary: the status
// decides, and a 4xx stays an error the run has to explain.
test("read-only cleanup listings retry only edge failures", () => {
  for (const status of [500, 502, 503, 504, 524]) {
    assert.equal(isTransientListingFailure({ statusCode: String(status), message: "" }), true, `HTTP ${status} is the edge`);
  }
  for (const status of [400, 401, 403, 404, 409]) {
    assert.equal(isTransientListingFailure({ status: status, message: "" }), false, `HTTP ${status} is a contract rejection`);
  }
  assert.equal(isTransientListingFailure({ name: "AuthRetryableFetchError", message: "request to https://x/auth/v1/admin/users failed, reason: socket hang up" }), true);
  assert.equal(isTransientListingFailure({ message: "row-level security policy denies this listing" }), false, "an unstatused contract message must not retry");
  assert.equal(isTransientListingFailure(null), false, "a successful read is not a retry candidate");
});

// The predicate alone would pass with the listings unwired, so this drives the same function cleanup calls
// and counts the reads: a 524 page is re-read until it returns, a 403 is handed back after one read, and
// three attempts is where the loop stops.
test("the cleanup listing loop re-reads the edge and never a rejection", async () => {
  let reads = 0;
  const flaky = await retryListing(async () => {
    reads += 1;
    return reads < 3 ? { error: { statusCode: "524", message: "gateway timeout" } } : { data: ["row"], error: null };
  });
  assert.deepEqual([reads, flaky.data], [3, ["row"]], "a gateway 524 must be re-read rather than reported");
  reads = 0;
  const denied = await retryListing(async () => {
    reads += 1;
    return { error: { status: 403, message: "the bucket grant denies this listing" } };
  });
  assert.deepEqual([reads, denied.error.status], [1, 403], "a contract rejection must reach cleanup unwrapped");
  reads = 0;
  const down = await retryListing(async () => {
    reads += 1;
    return { error: { statusCode: "502", message: "bad gateway" } };
  });
  assert.deepEqual([reads, Boolean(down.error)], [3, true], "the listing loop must stop at attempt three");
});
