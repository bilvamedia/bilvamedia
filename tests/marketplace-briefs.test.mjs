import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { createServer } from "vite";
import {
  actionQuery, authenticatedDb, base, call, createPortfolioItem, createProfile, createPublicProfile, db,
  directRpc, expectError, fetchWithGatewayRetry, finalResidueSweep, get, hostedCase, linkedQuery, payload,
  seedProfileLinks, user,
} from "./marketplace-test-helpers.mjs";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { briefInputSchema } = await vite.ssrLoadModule("/marketplace/schemas.ts");
after(() => vite.close());

const validBrief = {
  title: "Voice-over for a documentary",
  description: "A five-minute independent documentary needs a warm English narration.",
  roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"],
  deliverables: "One recorded WAV and one clean MP3.",
  acceptanceCriteria: "Clear speech, no clipping, and delivery within seven days.",
  deadline: "2099-12-31", city: "Hyderabad", remote: true, languages: ["English"],
  collaborationMode: "paid", reciprocalDeliverable: null, budgetMin: null, budgetMax: null, currency: null,
  paymentChannel: "Bank transfer outside Takeok", usageRights: "Online documentary use worldwide",
  attribution: "Narrator credit", revisionLimit: 1,
  cancellationTerms: "Cancel before recording begins for no fee.", visibility: "verified",
};

const javascriptWhitespace = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const surroundWithJavaScriptWhitespace = (value) => `${javascriptWhitespace}${value}${javascriptWhitespace}`;
const requiredTextKeys = ["title", "description", "deliverables", "acceptanceCriteria", "city", "usageRights", "attribution", "cancellationTerms"];
const arrayTextKeys = ["roleIds", "skillIds", "languages"];
const textLimits = {
  title: 140, description: 3000, deliverables: 2000, acceptanceCriteria: 2000, city: 100,
  usageRights: 1000, attribution: 500, cancellationTerms: 1000, roleIds: 80, skillIds: 80, languages: 60,
};
const textColumns = {
  title: "title", description: "description", deliverables: "deliverables", acceptanceCriteria: "acceptance_criteria",
  city: "city", usageRights: "usage_rights", attribution: "attribution", cancellationTerms: "cancellation_terms",
  roleIds: "role_ids", skillIds: "skill_ids", languages: "languages", reciprocalDeliverable: "reciprocal_deliverable",
  paymentChannel: "payment_channel",
};

function briefRow(ownerId, overrides = {}) {
  return {
    owner_id: ownerId, title: validBrief.title, description: validBrief.description,
    role_ids: validBrief.roleIds, skill_ids: validBrief.skillIds, deliverables: validBrief.deliverables,
    acceptance_criteria: validBrief.acceptanceCriteria, deadline: validBrief.deadline, city: validBrief.city,
    remote: validBrief.remote, languages: validBrief.languages, collaboration_mode: "paid",
    reciprocal_deliverable: null, budget_min: null, budget_max: null, currency: null,
    payment_channel: validBrief.paymentChannel, usage_rights: validBrief.usageRights,
    attribution: validBrief.attribution, revision_limit: validBrief.revisionLimit,
    cancellation_terms: validBrief.cancellationTerms, visibility: "verified", status: "published",
    ...overrides,
  };
}

function assertTrimmedValue(value, label) {
  const values = Array.isArray(value) ? value : [value];
  for (const entry of values) {
    assert.equal(entry, entry.trim(), `${label} must have no JavaScript edge whitespace`);
  }
}

hostedCase("all brief and discovery actions require a valid bearer token", async () => {
  for (const action of ["brief.create", "brief.invite", "brief.list", "brief.get", "brief.providers", "profile.list", "portfolio.list"]) {
    const response = await fetchWithGatewayRetry(`${base}?action=${action}`, {
      method: action === "brief.create" || action === "brief.invite" ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      ...(action === "brief.create" || action === "brief.invite" ? { body: JSON.stringify(validBrief) } : {}),
    });
    assert.equal(response.status, 401, `${action}: ${await response.clone().text()}`);
    assert.equal((await payload(response)).error.code, "unauthorized");
  }
});

test("brief schema is strict and mode-specific before any taxonomy lookup", () => {
  assert.equal(briefInputSchema.safeParse(validBrief).success, true);
  assert.equal(briefInputSchema.safeParse({ ...validBrief, budgetMin: 9999999999.99, budgetMax: 9999999999.99, currency: "INR" }).success, true);
  assert.equal(briefInputSchema.safeParse({ ...validBrief, collaborationMode: "barter", paymentChannel: null, reciprocalDeliverable: "Portrait session" }).success, true);
  assert.equal(briefInputSchema.safeParse({ ...validBrief, collaborationMode: "skill_exchange", paymentChannel: null }).success, true);
  const invalid = [
    { ...validBrief, unknown: true },
    { ...validBrief, roleIds: [...validBrief.roleIds, "voice-over-reader"] },
    { ...validBrief, skillIds: [...validBrief.skillIds, "narrator-documentary"] },
    { ...validBrief, languages: ["English", " English "] },
    { ...validBrief, remote: "true" },
    { ...validBrief, revisionLimit: "1" },
    { ...validBrief, revisionLimit: 1.5 },
    { ...validBrief, deadline: "2099-02-30" },
    { ...validBrief, deadline: "2000-01-01" },
    { ...validBrief, budgetMin: 1, budgetMax: null, currency: "INR" },
    { ...validBrief, budgetMin: 1.001, budgetMax: 2, currency: "INR" },
    { ...validBrief, budgetMin: 0.001, budgetMax: 2, currency: "INR" },
    { ...validBrief, budgetMin: 9999999999.991, budgetMax: 9999999999.991, currency: "INR" },
    { ...validBrief, budgetMin: 10000000000, budgetMax: 10000000000, currency: "INR" },
    { ...validBrief, budgetMin: 2, budgetMax: 1, currency: "INR" },
    { ...validBrief, currency: "INR" },
    { ...validBrief, paymentChannel: null },
    { ...validBrief, reciprocalDeliverable: "Forbidden paid deliverable" },
    { ...validBrief, collaborationMode: "barter", paymentChannel: null, reciprocalDeliverable: null },
    { ...validBrief, collaborationMode: "barter", paymentChannel: null, budgetMin: 1, budgetMax: 2, currency: "INR", reciprocalDeliverable: "Portrait session" },
    { ...validBrief, collaborationMode: "skill_exchange", paymentChannel: null, budgetMin: 1, budgetMax: 2, currency: "INR" },
    { ...validBrief, collaborationMode: "skill_exchange", paymentChannel: null, reciprocalDeliverable: "Production deliverable" },
  ];
  for (const [index, value] of invalid.entries()) {
    assert.equal(briefInputSchema.safeParse(value).success, false, `Invalid brief case ${index} must fail`);
  }
});

test("brief schema rejects paired null currency and every JavaScript whitespace-only field", () => {
  assert.equal(briefInputSchema.safeParse({ ...validBrief, budgetMin: 100, budgetMax: 200, currency: null }).success, false);
  for (const whitespace of [...javascriptWhitespace]) {
    assert.equal(briefInputSchema.safeParse({ ...validBrief, title: whitespace }).success, false,
      `Title containing only U+${whitespace.codePointAt(0).toString(16).toUpperCase()} must fail`);
  }
  for (const key of requiredTextKeys) {
    assert.equal(briefInputSchema.safeParse({ ...validBrief, [key]: javascriptWhitespace }).success, false, `${key} must be nonblank`);
  }
  for (const key of arrayTextKeys) {
    assert.equal(briefInputSchema.safeParse({ ...validBrief, [key]: [javascriptWhitespace] }).success, false, `${key} entries must be nonblank`);
  }
  assert.equal(briefInputSchema.safeParse({ ...validBrief, paymentChannel: javascriptWhitespace }).success, false);
  assert.equal(briefInputSchema.safeParse({
    ...validBrief, collaborationMode: "barter", paymentChannel: null, reciprocalDeliverable: javascriptWhitespace,
  }).success, false);
});

async function publish(actor, overrides = {}, key) {
  const response = await call("brief.create", actor.token, { ...validBrief, ...overrides }, key);
  assert.equal(response.status, 201, await response.clone().text());
  return (await payload(response)).brief;
}

async function matchingProfile(actor, overrides = {}) {
  const { links: _links, approved: _approved, ...profileOverrides } = overrides;
  const profile = await createPublicProfile(actor.id, {
    languages: ["English", "Hindi"], collaboration_modes: ["paid"], ...profileOverrides,
  });
  await seedProfileLinks(profile.id, { roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"] });
  return profile;
}

async function portfolio(profile, overrides = {}) {
  return createPortfolioItem(profile.id, overrides);
}

async function rawGet(query, token) {
  const entries = [...new URLSearchParams(query)];
  const [action, ...filters] = entries;
  const params = new URLSearchParams();
  params.append("action", action[1]);
  for (const [key, value] of filters) params.append(key, value);
  assert.deepEqual([...params], entries, "rawGet must preserve the explicit action and duplicate query keys");
  return fetchWithGatewayRetry(`${base}?${params}`, { headers: { Authorization: `Bearer ${token}` } });
}

hostedCase("invalid authentication and unverified actors cannot use any Task 8 action", async () => {
  const pending = await user({ approved: false });
  const id = "00000000-0000-4000-8000-000000000001";
  for (const action of ["brief.create", "brief.invite", "brief.list", "brief.get", "brief.providers", "profile.list", "portfolio.list"]) {
    const response = await fetchWithGatewayRetry(`${base}?action=${action}`, {
      method: "POST", headers: { Authorization: "Bearer malformed", "Content-Type": "application/json" }, body: "{}",
    });
    await expectError(response, 401, "unauthorized");
    const body = action === "brief.create" ? validBrief : action === "brief.invite" ? { briefId: id, userId: id } : undefined;
    const denied = body === undefined ? await get(`${action}&${action === "brief.get" || action === "brief.providers" ? `brief_id=${id}` : action === "portfolio.list" ? `profile_id=${id}` : ""}`, pending.token)
      : await call(action, pending.token, body);
    await expectError(denied, 403, "verification_required");
  }
});

hostedCase("brief creation publishes camelCase data, validates taxonomy, and audits no private content", async () => {
  const owner = await user();
  const unrelated = await user();
  const brief = await publish(owner, {
    title: "  Trimmed title  ", budgetMin: 1000.5, budgetMax: 2000, currency: "INR",
    languages: ["English", "Hindi"],
  });
  assert.equal(brief.ownerId, owner.id);
  assert.equal(brief.title, "Trimmed title");
  assert.equal(brief.status, "published");
  assert.equal(brief.roleIds[0], "voice-over-reader");
  assert.equal(brief.budgetMin, 1000.5);
  assert.equal(brief.paymentChannel, validBrief.paymentChannel);
  assert.equal((await get(`brief.get&brief_id=${brief.id}`, unrelated.token)).status, 200);
  await expectError(await call("brief.create", owner.token, { ...validBrief, roleIds: ["actor"], skillIds: ["narrator-documentary"] }), 422, "invalid_submission");
  await expectError(await call("brief.create", owner.token, { ...validBrief, roleIds: ["missing-role"] }), 422, "invalid_submission");
  await expectError(await call("brief.create", owner.token, { ...validBrief, currency: "INR" }), 422, "validation_failed");
  const { data: audits, error } = await db.from("audit_events").select("action,metadata").eq("subject_id", brief.id);
  assert.equal(error, null);
  assert.deepEqual(audits, [{ action: "brief.publish", metadata: {} }]);
});

hostedCase("HTTP and strict schema reject paired null currency and whitespace-only brief fields", async () => {
  const owner = await user();
  const malformed = [
    { ...validBrief, budgetMin: 100, budgetMax: 200, currency: null },
    ...requiredTextKeys.map((key) => ({ ...validBrief, [key]: javascriptWhitespace })),
    ...arrayTextKeys.map((key) => ({ ...validBrief, [key]: [javascriptWhitespace] })),
    { ...validBrief, paymentChannel: javascriptWhitespace },
    { ...validBrief, collaborationMode: "barter", paymentChannel: null, reciprocalDeliverable: javascriptWhitespace },
  ];
  for (const [index, body] of malformed.entries()) {
    assert.equal(briefInputSchema.safeParse(body).success, false, `Schema case ${index} must fail`);
    await expectError(await call("brief.create", owner.token, body), 422, "validation_failed", `HTTP case ${index}`);
  }
  const { data: briefs } = await db.from("briefs").select("id").eq("owner_id", owner.id);
  const { data: reservations } = await db.from("idempotency_keys").select("key").eq("actor_id", owner.id);
  assert.deepEqual(briefs, []);
  assert.deepEqual(reservations, []);
});

hostedCase("direct create RPC rejects paired null currency before replay or persistence", async () => {
  const owner = await user();
  const invalid = {
    ...validBrief, title: `Null currency ${crypto.randomUUID()}`, budgetMin: 100, budgetMax: 200, currency: null,
  };
  const invalidKey = crypto.randomUUID();
  const rejected = await directRpc("marketplace_brief_create", owner.id, invalid, { key: invalidKey });
  assert.ok(rejected.error, "Paid budgets with null currency must fail");
  assert.match(rejected.error.message, /^invalid_submission: Budgets must be paired, ordered, and in INR$/);
  const { data: rejectedBriefs } = await db.from("briefs").select("id").eq("owner_id", owner.id).eq("title", invalid.title);
  const { data: rejectedKeys } = await db.from("idempotency_keys").select("key").eq("actor_id", owner.id).eq("key", invalidKey);
  assert.deepEqual(rejectedBriefs, []);
  assert.deepEqual(rejectedKeys, []);

  const valid = { ...validBrief, title: `Replay guard ${crypto.randomUUID()}` };
  const replayKey = crypto.randomUUID();
  const created = await directRpc("marketplace_brief_create", owner.id, valid, { key: replayKey });
  assert.equal(created.error, null);
  assert.equal(created.data.status, 201);
  const malformedReplay = await directRpc("marketplace_brief_create", owner.id, invalid, {
    key: replayKey, hash: createHash("sha256").update(JSON.stringify(valid)).digest("hex"),
  });
  assert.ok(malformedReplay.error, "Malformed commercial terms must not replay cached success");
  assert.match(malformedReplay.error.message, /^invalid_submission: Budgets must be paired, ordered, and in INR$/);
});

hostedCase("direct service insert enforces NULL-safe paid commercial terms", async () => {
  const owner = await user();
  const title = `Null currency table ${crypto.randomUUID()}`;
  const inserted = await db.from("briefs").insert(briefRow(owner.id, {
    title, budget_min: 100, budget_max: 200, currency: null,
  }));
  assert.ok(inserted.error, "The table must reject paired budgets with null currency");
  assert.equal(inserted.error.code, "23514");
  assert.match(inserted.error.message, /briefs_commercial_terms/);
  const { data } = await db.from("briefs").select("id").eq("owner_id", owner.id).eq("title", title);
  assert.deepEqual(data, []);
});

hostedCase("direct create RPC rejects JavaScript whitespace-only text and array values before persistence", async () => {
  const owner = await user();
  const examples = ["\t\n", "\u00a0", "\ufeff", "\u1680", javascriptWhitespace];
  const invalid = [
    ...requiredTextKeys.map((key, index) => ({
      key, body: { ...validBrief, [key]: examples[index % examples.length] },
      message: "invalid_submission: Brief text fields are invalid",
    })),
    { key: "roleIds", body: { ...validBrief, roleIds: ["\u00a0"] }, message: "invalid_submission: Select 1 to 8 valid roles" },
    { key: "skillIds", body: { ...validBrief, skillIds: ["\ufeff"] }, message: "invalid_submission: Select 1 to 30 valid skills" },
    { key: "languages", body: { ...validBrief, languages: ["\u1680"] }, message: "invalid_submission: Languages must contain 1 to 10 nonblank names" },
    {
      key: "reciprocalDeliverable",
      body: { ...validBrief, collaborationMode: "barter", paymentChannel: null, reciprocalDeliverable: "\u00a0" },
      message: "invalid_submission: Reciprocal deliverable must be nonblank or null",
    },
    {
      key: "paymentChannel", body: { ...validBrief, paymentChannel: "\ufeff" },
      message: "invalid_submission: Payment channel must be nonblank or null",
    },
  ];
  for (const { key, body, message } of invalid) {
    const result = await directRpc("marketplace_brief_create", owner.id, body, { key: crypto.randomUUID() });
    assert.ok(result.error, `${key} whitespace-only input must fail`);
    assert.equal(result.error.message, message, key);
    assert.doesNotMatch(result.error.message, /invalid input syntax|cannot cast|out of range/);
    const { data: briefs } = await db.from("briefs").select("id").eq("owner_id", owner.id);
    const { data: reservations } = await db.from("idempotency_keys").select("key").eq("actor_id", owner.id);
    assert.deepEqual(briefs, [], `${key} must not persist a brief`);
    assert.deepEqual(reservations, [], `${key} must not reserve idempotency`);
  }
});

hostedCase("direct create RPC detects duplicates after JavaScript whitespace normalization", async () => {
  const owner = await user();
  const padded = (value) => `\u00a0${value}\ufeff`;
  const invalid = [
    { roleIds: [padded("voice-over-reader"), "voice-over-reader"], message: "invalid_submission: Role IDs must be unique" },
    { skillIds: [padded("narrator-documentary"), "narrator-documentary"], message: "invalid_submission: Skill IDs must be unique" },
    { languages: [padded("English"), "English"], message: "invalid_submission: Languages must be unique" },
  ];
  for (const [index, { message, ...fields }] of invalid.entries()) {
    const result = await directRpc("marketplace_brief_create", owner.id, { ...validBrief, ...fields }, { key: crypto.randomUUID() });
    assert.ok(result.error, `Duplicate case ${index} must fail`);
    assert.equal(result.error.message, message);
  }
  const { data: briefs } = await db.from("briefs").select("id").eq("owner_id", owner.id);
  const { data: reservations } = await db.from("idempotency_keys").select("key").eq("actor_id", owner.id);
  assert.deepEqual(briefs, []);
  assert.deepEqual(reservations, []);
});

hostedCase("direct create RPC trims all JavaScript whitespace before length checks and insertion", async () => {
  const owner = await user();
  const paid = {
    ...validBrief,
    title: surroundWithJavaScriptWhitespace("T".repeat(textLimits.title)),
    description: surroundWithJavaScriptWhitespace(validBrief.description),
    roleIds: [surroundWithJavaScriptWhitespace("voice-over-reader")],
    skillIds: [surroundWithJavaScriptWhitespace("narrator-documentary")],
    deliverables: surroundWithJavaScriptWhitespace(validBrief.deliverables),
    acceptanceCriteria: surroundWithJavaScriptWhitespace(validBrief.acceptanceCriteria),
    city: surroundWithJavaScriptWhitespace(validBrief.city),
    languages: [surroundWithJavaScriptWhitespace(validBrief.languages[0])],
    paymentChannel: surroundWithJavaScriptWhitespace("P".repeat(120)),
    usageRights: surroundWithJavaScriptWhitespace(validBrief.usageRights),
    attribution: surroundWithJavaScriptWhitespace(validBrief.attribution),
    cancellationTerms: surroundWithJavaScriptWhitespace(validBrief.cancellationTerms),
  };
  const expectedPaid = briefInputSchema.parse(paid);
  const createdPaid = await directRpc("marketplace_brief_create", owner.id, paid, { key: crypto.randomUUID() });
  assert.equal(createdPaid.error, null);
  assert.equal(createdPaid.data.status, 201);
  const paidId = createdPaid.data.body.brief.id;
  const { data: storedPaid, error: paidError } = await db.from("briefs").select("*").eq("id", paidId).single();
  assert.equal(paidError, null);
  for (const key of [...requiredTextKeys, ...arrayTextKeys, "paymentChannel"]) {
    const actual = storedPaid[textColumns[key]];
    const expected = expectedPaid[key];
    assert.deepEqual(structuredClone(actual), structuredClone(expected),
      `${key} must match Zod normalization: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
    assertTrimmedValue(actual, key);
    assertTrimmedValue(createdPaid.data.body.brief[textColumns[key]], `returned ${key}`);
  }

  const barter = {
    ...validBrief, collaborationMode: "barter", paymentChannel: null,
    reciprocalDeliverable: surroundWithJavaScriptWhitespace("Portrait session"),
    title: surroundWithJavaScriptWhitespace("Barter title"),
  };
  const expectedBarter = briefInputSchema.parse(barter);
  const createdBarter = await directRpc("marketplace_brief_create", owner.id, barter, { key: crypto.randomUUID() });
  assert.equal(createdBarter.error, null);
  const barterId = createdBarter.data.body.brief.id;
  const { data: storedBarter } = await db.from("briefs").select("*").eq("id", barterId).single();
  assert.equal(storedBarter.reciprocal_deliverable, expectedBarter.reciprocalDeliverable);
  assertTrimmedValue(storedBarter.reciprocal_deliverable, "reciprocalDeliverable");
  assertTrimmedValue(createdBarter.data.body.brief.reciprocal_deliverable, "returned reciprocalDeliverable");

  const oversized = await directRpc("marketplace_brief_create", owner.id, {
    ...paid, title: surroundWithJavaScriptWhitespace("T".repeat(textLimits.title + 1)),
  }, { key: crypto.randomUUID() });
  assert.ok(oversized.error);
  assert.equal(oversized.error.message, "invalid_submission: Brief text fields are invalid");
  const { data: briefs } = await db.from("briefs").select("id").eq("owner_id", owner.id);
  assert.equal(briefs.length, 2, "Only the two valid trimmed briefs may persist");
});

hostedCase("direct table insert rejects whitespace-only and null constrained brief content", async () => {
  const owner = await user();
  const invalid = [
    ...requiredTextKeys.map((key) => [key, briefRow(owner.id, { [textColumns[key]]: javascriptWhitespace })]),
    ["roleIds", briefRow(owner.id, { role_ids: [javascriptWhitespace] })],
    ["skillIds", briefRow(owner.id, { skill_ids: [javascriptWhitespace] })],
    ["languages", briefRow(owner.id, { languages: [javascriptWhitespace] })],
    ["null roleIds", briefRow(owner.id, { role_ids: ["voice-over-reader", null] })],
    ["null skillIds", briefRow(owner.id, { skill_ids: ["narrator-documentary", null] })],
    ["null languages", briefRow(owner.id, { languages: ["English", null] })],
    ["reciprocalDeliverable", briefRow(owner.id, {
      collaboration_mode: "barter", payment_channel: null, reciprocal_deliverable: javascriptWhitespace,
    })],
    ["paymentChannel", briefRow(owner.id, { payment_channel: javascriptWhitespace })],
  ];
  for (const [key, row] of invalid) {
    const inserted = await db.from("briefs").insert({ ...row, title: key === "title" ? javascriptWhitespace : `Table ${key} ${crypto.randomUUID()}` });
    assert.ok(inserted.error, `${key} invalid table content must fail`);
    assert.equal(inserted.error.code, "23514", key);
    assert.match(inserted.error.message, /briefs_nonblank_content/, key);
  }
  const { data } = await db.from("briefs").select("id").eq("owner_id", owner.id);
  assert.deepEqual(data, []);
});

hostedCase("direct create RPC validates JSON before casts and before reserving idempotency", async () => {
  const owner = await user();
  const invalid = [
    null, [], { ...validBrief, extra: true }, { ...validBrief, roleIds: "voice-over-reader" },
    { ...validBrief, roleIds: [1] }, { ...validBrief, roleIds: [] },
    { ...validBrief, deadline: "not-a-date" }, { ...validBrief, deadline: "2099-02-30" },
    { ...validBrief, remote: "true" }, { ...validBrief, revisionLimit: "1" },
    { ...validBrief, revisionLimit: 1.5 }, { ...validBrief, budgetMin: "1" },
    { ...validBrief, budgetMin: 1, budgetMax: 2, currency: "USD" },
    { ...validBrief, currency: "INR" },
    { ...validBrief, collaborationMode: "skill_exchange", paymentChannel: null, reciprocalDeliverable: "No" },
  ];
  for (const body of invalid) {
    const result = await directRpc("marketplace_brief_create", owner.id, body, { key: `malformed-${crypto.randomUUID()}` });
    assert.ok(result.error, "Malformed payload must fail");
    assert.match(result.error.message, /^invalid_submission:/);
    assert.doesNotMatch(result.error.message, /invalid input syntax|cannot cast|out of range/);
  }
  const malformedWithExistingKey = await directRpc("marketplace_brief_create", owner.id, { ...validBrief, remote: "false" }, { key: "not-reserved-malformed-key" });
  assert.match(malformedWithExistingKey.error.message, /^invalid_submission:/);
  const currencyWithoutBudget = await directRpc("marketplace_brief_create", owner.id, { ...validBrief, currency: "INR" }, { key: crypto.randomUUID() });
  assert.match(currencyWithoutBudget.error.message, /^invalid_submission: Budgets must be paired, ordered, and in INR$/);
  const { data: reservations } = await db.from("idempotency_keys").select("key").eq("actor_id", owner.id);
  assert.deepEqual(reservations, []);
});

hostedCase("idempotent creation replays only after current eligibility and taxonomy checks", async () => {
  const owner = await user();
  const key = crypto.randomUUID();
  const first = await call("brief.create", owner.token, validBrief, key);
  assert.equal(first.status, 201);
  const firstBrief = (await payload(first)).brief;
  const replay = await call("brief.create", owner.token, validBrief, key);
  assert.equal(replay.status, 201);
  assert.equal((await payload(replay)).brief.id, firstBrief.id);
  assert.equal((await db.from("briefs").update({ visibility: "invite_only" }).eq("id", firstBrief.id)).error, null);
  await expectError(await call("brief.create", owner.token, validBrief, key), 409, "invalid_transition");
  assert.equal((await db.from("briefs").update({ visibility: "verified" }).eq("id", firstBrief.id)).error, null);
  await expectError(await call("brief.create", owner.token, { ...validBrief, title: "Different" }, key), 409, "idempotency_conflict");
  assert.equal((await db.from("marketplace_users").update({ verification_status: "rejected" }).eq("id", owner.id)).error, null);
  await expectError(await call("brief.create", owner.token, validBrief, key), 403, "verification_required");
  const direct = await directRpc("marketplace_brief_create", owner.id, validBrief, { key });
  assert.match(direct.error.message, /^verification_required:/);
  assert.equal((await db.from("marketplace_users").update({ verification_status: "approved" }).eq("id", owner.id)).error, null);
  const syntheticRole = `task8-role-${crypto.randomUUID()}`;
  const syntheticSkill = `task8-skill-${crypto.randomUUID()}`;
  try {
    assert.equal((await db.from("roles").insert({ id: syntheticRole, label: "Synthetic role", description: "Task 8 cleanup fixture" })).error, null);
    assert.equal((await db.from("skills").insert({ id: syntheticSkill, role_id: syntheticRole, label: "Synthetic skill" })).error, null);
    const taxonomyKey = crypto.randomUUID();
    const taxonomyBrief = { ...validBrief, roleIds: [syntheticRole], skillIds: [syntheticSkill] };
    assert.equal((await call("brief.create", owner.token, taxonomyBrief, taxonomyKey)).status, 201);
    assert.equal((await db.from("roles").update({ active: false }).eq("id", syntheticRole)).error, null);
    const staleTaxonomy = await directRpc("marketplace_brief_create", owner.id, taxonomyBrief, { key: taxonomyKey });
    assert.match(staleTaxonomy.error.message, /^invalid_submission:/);
  } finally {
    assert.equal((await db.from("skills").delete().eq("id", syntheticSkill)).error, null);
    assert.equal((await db.from("roles").delete().eq("id", syntheticRole)).error, null);
  }
});

hostedCase("invite-only visibility distinguishes owner, invitee, outsider, and moderator without exposing invites", async () => {
  const owner = await user();
  const invitee = await user();
  const outsider = await user();
  const pending = await user({ approved: false });
  const moderator = await user({ role: "moderator" });
  const brief = await publish(owner, { visibility: "invite_only" });
  assert.equal((await get(`brief.get&brief_id=${brief.id}`, owner.token)).status, 200);
  assert.equal((await get(`brief.get&brief_id=${brief.id}`, moderator.token)).status, 404);
  assert.equal((await get(`brief.get&brief_id=${brief.id}`, outsider.token)).status, 404);
  const nonOwnerInvite = await call("brief.invite", invitee.token, { briefId: brief.id, userId: outsider.id });
  await expectError(nonOwnerInvite, 403, "forbidden");
  const directNonOwner = await directRpc("marketplace_brief_invite", invitee.id, { briefId: brief.id, userId: outsider.id });
  assert.match(directNonOwner.error.message, /^forbidden:/);
  const moderatorInvite = await call("brief.invite", moderator.token, { briefId: brief.id, userId: outsider.id });
  await expectError(moderatorInvite, 403, "forbidden");
  await expectError(await call("brief.invite", owner.token, { briefId: brief.id, userId: owner.id }), 422, "invalid_submission");
  await expectError(await call("brief.invite", owner.token, { briefId: brief.id, userId: pending.id }), 422, "invalid_submission");
  const invited = await call("brief.invite", owner.token, { briefId: brief.id, userId: invitee.id });
  assert.equal(invited.status, 200, await invited.clone().text());
  assert.equal((await get(`brief.get&brief_id=${brief.id}`, invitee.token)).status, 200);
  const outsiderList = await get("brief.list", outsider.token);
  assert.equal((await payload(outsiderList)).briefs.some((row) => row.id === brief.id), false);
  const directInvites = await authenticatedDb(invitee.token).from("brief_invites").select("*");
  assert.ok(directInvites.error);
  assert.equal(directInvites.data, null);
  const { data: audits } = await db.from("audit_events").select("metadata").eq("subject_id", brief.id).eq("action", "brief.invite");
  assert.deepEqual(audits, [{ metadata: {} }]);
  assert.equal(JSON.stringify(audits).includes(invitee.id), false);
  await expectError(await call("brief.invite", owner.token, { briefId: brief.id, userId: invitee.id, extra: true }), 422, "validation_failed");
  await expectError(await call("brief.invite", owner.token, { briefId: "not-a-uuid", userId: invitee.id }), 422, "validation_failed");
  assert.equal((await db.from("briefs").update({ status: "closed" }).eq("id", brief.id)).error, null);
  await expectError(await call("brief.invite", owner.token, { briefId: brief.id, userId: outsider.id }), 409, "invalid_transition");
  assert.equal((await get(`brief.get&brief_id=${brief.id}`, invitee.token)).status, 404);
  assert.equal((await get(`brief.get&brief_id=${brief.id}`, owner.token)).status, 200);
});

hostedCase("direct invite RPC rejects malformed payloads without reserving keys", async () => {
  const owner = await user();
  const invitee = await user({ session: false });
  const brief = await publish(owner, { visibility: "invite_only" });
  for (const body of [null, [], {}, { briefId: "bad", userId: invitee.id }, { briefId: brief.id, userId: 1 }, { briefId: brief.id, userId: invitee.id, extra: true }]) {
    const result = await directRpc("marketplace_brief_invite", owner.id, body, { key: crypto.randomUUID() });
    assert.ok(result.error);
    assert.match(result.error.message, /^invalid_submission:/);
  }
  const { data } = await db.from("idempotency_keys").select("key").eq("actor_id", owner.id).eq("route", "marketplace_brief_invite");
  assert.deepEqual(data, []);
});

hostedCase("invitation replay cannot bypass ownership, publication, invitation, or invitee eligibility", async () => {
  const owner = await user();
  const other = await user({ session: false });
  const invitee = await user({ session: false });
  const brief = await publish(owner, { visibility: "invite_only" });
  const key = crypto.randomUUID();
  const body = { briefId: brief.id, userId: invitee.id };
  assert.equal((await call("brief.invite", owner.token, body, key)).status, 200);
  const replay = await call("brief.invite", owner.token, body, key);
  assert.equal(replay.status, 200);
  await expectError(await call("brief.invite", owner.token, { ...body, userId: other.id }, key), 409, "idempotency_conflict");
  assert.equal((await db.from("brief_invites").delete().eq("brief_id", brief.id).eq("user_id", invitee.id)).error, null);
  const removedInvite = await directRpc("marketplace_brief_invite", owner.id, body, { key });
  assert.ok(removedInvite.error, "A removed invitation must not replay cached success");
  assert.match(removedInvite.error.message, /^invalid_transition:/);
  assert.equal((await db.from("marketplace_users").update({ verification_status: "rejected" }).eq("id", invitee.id)).error, null);
  const revokedInvitee = await directRpc("marketplace_brief_invite", owner.id, body, { key });
  assert.match(revokedInvitee.error.message, /^invalid_submission:/);
  await db.from("marketplace_users").update({ verification_status: "approved" }).eq("id", invitee.id);
  assert.equal((await db.from("briefs").update({ owner_id: other.id }).eq("id", brief.id)).error, null);
  const changedOwner = await directRpc("marketplace_brief_invite", owner.id, body, { key });
  assert.match(changedOwner.error.message, /^forbidden:/);
  assert.equal((await db.from("briefs").update({ owner_id: owner.id, status: "draft" }).eq("id", brief.id)).error, null);
  const draft = await directRpc("marketplace_brief_invite", owner.id, body, { key });
  assert.match(draft.error.message, /^invalid_transition:/);
});

hostedCase("cohort visibility requires published brief and currently eligible owner while owner can read drafts", async () => {
  const owner = await user();
  const viewer = await user();
  const brief = await publish(owner);
  assert.equal((await get(`brief.get&brief_id=${brief.id}`, viewer.token)).status, 200);
  for (const status of ["draft", "closed"]) {
    await db.from("briefs").update({ status }).eq("id", brief.id);
    assert.equal((await get(`brief.get&brief_id=${brief.id}`, viewer.token)).status, 404);
    assert.equal((await get(`brief.get&brief_id=${brief.id}`, owner.token)).status, 200);
  }
  await db.from("briefs").update({ status: "published" }).eq("id", brief.id);
  await db.from("marketplace_users").update({ verification_status: "rejected" }).eq("id", owner.id);
  assert.equal((await get(`brief.get&brief_id=${brief.id}`, viewer.token)).status, 404);
  const helper = await authenticatedDb(viewer.token).rpc("marketplace_brief_visible", { p_brief: brief.id });
  assert.equal(helper.error, null);
  assert.equal(helper.data, false);
});

hostedCase("provider matching enforces all criteria, invitations, availability, self, and bidirectional blocks", async () => {
  const owner = await user();
  const brief = await publish(owner, { languages: ["English", "Hindi"], remote: false, visibility: "invite_only" });
  const cases = [
    ["match", {}],
    ["language", { languages: ["English"] }],
    ["role", { links: { roleIds: ["actor"], skillIds: ["actor-screen"] } }],
    ["skill", { links: { roleIds: ["voice-over-reader"], skillIds: ["narrator-commercial"] } }],
    ["mode", { collaboration_modes: ["barter"] }],
    ["city", { city: "Mumbai" }],
    ["unavailable", { availability_status: "unavailable" }],
    ["private", { visibility: "private" }],
    ["pending", { visibility: "pending" }],
    ["suspended", { visibility: "suspended" }],
    ["unverified", { approved: false }],
  ];
  const providers = [];
  for (const [name, options] of cases) {
    const actor = await user({ approved: options.approved !== false, session: name === "match" });
    const profile = await matchingProfile(actor, options);
    await seedProfileLinks(profile.id, options.links ?? { roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"] });
    assert.equal((await call("brief.invite", owner.token, { briefId: brief.id, userId: actor.id })).status, name === "unverified" ? 422 : 200);
    providers.push([name, actor]);
  }
  const uninvited = await user({ session: false });
  await matchingProfile(uninvited);
  const limited = await user({ session: false });
  const limitedProfile = await matchingProfile(limited, { availability_status: "limited" });
  assert.equal((await call("brief.invite", owner.token, { briefId: brief.id, userId: limited.id })).status, 200);
  const remoteOwner = await user();
  const remoteBrief = await publish(remoteOwner, { languages: ["English", "Hindi"], remote: true, visibility: "invite_only" });
  const remoteActor = providers[0][1];
  assert.equal((await call("brief.invite", remoteOwner.token, { briefId: remoteBrief.id, userId: remoteActor.id })).status, 200);
  await db.from("talent_profiles").update({ city: "Mumbai" }).eq("user_id", remoteActor.id);
  const remoteResult = await get(`brief.providers&brief_id=${remoteBrief.id}`, remoteOwner.token);
  assert.deepEqual((await payload(remoteResult)).providers.map((row) => row.userId), [remoteActor.id]);
  await db.from("talent_profiles").update({ city: "Hyderabad" }).eq("user_id", remoteActor.id);
  const result = await get(`brief.providers&brief_id=${brief.id}`, owner.token);
  assert.equal(result.status, 200, await result.clone().text());
  const providerBody = await payload(result);
  assert.deepEqual(providerBody.providers.map((row) => row.userId).sort(), [remoteActor.id, limited.id].sort());
  assert.equal(providerBody.providers.some((row) => row.userId === uninvited.id), false);
  assert.equal(providerBody.providers.find((row) => row.userId === limited.id).availabilityStatus, "limited");
  assert.equal(limitedProfile.availability_status, "limited");
  assert.equal((await get(`brief.providers&brief_id=${brief.id}`, remoteActor.token)).status, 404);
  await matchingProfile(owner);
  const ownerInvite = await call("brief.invite", owner.token, { briefId: brief.id, userId: owner.id });
  assert.equal(ownerInvite.status, 422);
  assert.equal((await payload(await get(`brief.providers&brief_id=${brief.id}`, owner.token))).providers.some((row) => row.userId === owner.id), false);
  for (const [blocker, blocked] of [[owner, remoteActor], [remoteActor, owner]]) {
    assert.equal((await db.from("blocks").insert({ blocker_id: blocker.id, blocked_id: blocked.id })).error, null);
    const blockedBody = await payload(await get(`brief.providers&brief_id=${brief.id}`, owner.token));
    assert.deepEqual(blockedBody.providers.map((row) => row.userId), [limited.id]);
    await db.from("blocks").delete().eq("blocker_id", blocker.id).eq("blocked_id", blocked.id);
  }
  for (const status of ["draft", "closed"]) {
    assert.equal((await db.from("briefs").update({ status }).eq("id", brief.id)).error, null);
    await expectError(await get(`brief.providers&brief_id=${brief.id}`, owner.token), 404, "brief_not_found");
  }
});

hostedCase("provider and profile lists use deterministic unique tie ordering and cap at 50", async () => {
  const owner = await user();
  // The exchange now holds labelled demo members and live demo briefs, so a fixture that filters on plain
  // "Hindi", or reads every published brief, would count rows this case never made. A per-run tag on the
  // language the brief requires, and on the city the list filters by, keeps every assertion measuring only
  // these rows: marketplace_provider_ineligibility (0006:497) rejects a provider missing any required
  // language, and brief.list's city filter (briefs.ts:88) is an equality match.
  const tag = crypto.randomUUID().slice(0, 8);
  const languages = ["English", `Hindi ${tag}`];
  const city = `Hyderabad ${tag}`;
  const actors = [];
  for (let index = 0; index < 52; index += 1) actors.push(await user({ session: false }));
  const rows = actors.map((actor) => ({
    user_id: actor.id, slug: `task8-cap-${crypto.randomUUID()}`, headline: "Actor", bio: "Synthetic actor",
    city, languages, collaboration_modes: ["paid"], availability: "Now",
    availability_status: "available", visibility: "public", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  }));
  const inserted = await db.from("talent_profiles").insert(rows).select("id,user_id");
  assert.equal(inserted.error, null);
  assert.equal((await db.from("profile_roles").insert(inserted.data.map((row) => ({ profile_id: row.id, role_id: "voice-over-reader" })))).error, null);
  assert.equal((await db.from("profile_skills").insert(inserted.data.map((row) => ({ profile_id: row.id, skill_id: "narrator-documentary" })))).error, null);
  const brief = await publish(owner, { languages, visibility: "verified" });
  const profilesResponse = await get(`profile.list&mode=paid&language=Hindi%20${tag}&role=voice-over-reader&skill=narrator-documentary`, owner.token);
  assert.equal(profilesResponse.status, 200, await profilesResponse.clone().text());
  const profiles = await payload(profilesResponse);
  assert.equal(profiles.profiles.length, 50);
  assert.deepEqual(profiles.profiles.map((row) => row.id), [...profiles.profiles.map((row) => row.id)].sort().slice(0, 50));
  const providersResponse = await get(`brief.providers&brief_id=${brief.id}`, owner.token);
  assert.equal(providersResponse.status, 200, await providersResponse.clone().text());
  const providers = await payload(providersResponse);
  assert.equal(providers.providers.length, 50);
  assert.deepEqual(providers.providers.map((row) => row.id), [...providers.providers.map((row) => row.id)].sort().slice(0, 50));
  const seedRows = Array.from({ length: 52 }, (_, index) => ({
    owner_id: owner.id, title: `Brief ${String(index).padStart(2, "0")}`, description: validBrief.description,
    role_ids: validBrief.roleIds, skill_ids: validBrief.skillIds, deliverables: validBrief.deliverables,
    acceptance_criteria: validBrief.acceptanceCriteria, deadline: validBrief.deadline, city, remote: true,
    languages: validBrief.languages, collaboration_mode: "paid", payment_channel: validBrief.paymentChannel,
    usage_rights: validBrief.usageRights, attribution: validBrief.attribution, revision_limit: 1,
    cancellation_terms: validBrief.cancellationTerms, visibility: "verified", status: "published",
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  }));
  assert.equal((await db.from("briefs").insert(seedRows)).error, null);
  assert.equal((await db.from("briefs").update({ created_at: "2026-01-01T00:00:00Z" }).eq("id", brief.id)).error, null);
  const briefs = await payload(await get(`brief.list&city=Hyderabad%20${tag}`, owner.token));
  assert.equal(briefs.briefs.length, 50);
  assert.deepEqual(briefs.briefs.map((row) => row.id), [...briefs.briefs.map((row) => row.id)].sort().slice(0, 50));
});

hostedCase("a language filter holding a space and an encoded ampersand reaches discovery as one value", async () => {
  const viewer = await user();
  // The tag keeps the two fixtures the only rows that can answer either query: a board holding real demo
  // members would otherwise satisfy "English" on its own and turn an exact-match assertion into a race with
  // unrelated data. The property under test is unchanged — a value with a space and a single-encoded
  // ampersand must arrive as one array element, and a plain value must not match the compound one.
  const tag = crypto.randomUUID().slice(0, 8);
  const compound = await matchingProfile(await user({ session: false }), { languages: [`English & ${tag}`, "Telugu"] });
  const separate = await matchingProfile(await user({ session: false }), { languages: [`English ${tag}`, "Telugu"] });
  const action = "profile.list&role=voice-over-reader&skill=narrator-documentary&mode=paid";
  const built = actionQuery(`${action}&language=English%20%26%20${tag}`);
  assert.match(built, new RegExp(`language=English\\+%26\\+${tag}`), "The ampersand must stay single-encoded while the spaces are re-emitted");
  assert.doesNotMatch(built, /%2526/, "Re-encoding an existing escape would deliver a literal percent sequence to the server");
  const compoundResponse = await get(`${action}&language=English%20%26%20${tag}`, viewer.token);
  assert.equal(compoundResponse.status, 200, await compoundResponse.clone().text());
  const compoundProfiles = (await payload(compoundResponse)).profiles;
  assert.deepEqual(compoundProfiles.map((row) => row.id), [compound.id],
    "One decoded language value must select the profile that lists it as a single entry, not the two-language profile");
  assert.deepEqual(compoundProfiles[0].languages, [`English & ${tag}`, "Telugu"], "The stored array element must come back intact");
  const splitResponse = await get(`${action}&language=English%20${tag}`, viewer.token);
  assert.equal(splitResponse.status, 200, await splitResponse.clone().text());
  assert.deepEqual((await payload(splitResponse)).profiles.map((row) => row.id), [separate.id],
    "The plain value must select the profile holding it as its own element");
});

hostedCase("all discovery filters reject duplicates, unknown keys, blanks, oversized strings, and invalid enums", async () => {
  const actor = await user();
  const id = crypto.randomUUID();
  const invalid = [
    "action=brief.list&city=Hyderabad&city=Mumbai", "action=brief.list&unknown=x", "action=brief.list&city=", "action=brief.list&city=+" + "x".repeat(101),
    "action=brief.list&mode=unknown", "action=brief.list&language=+" + "x".repeat(61), "action=brief.list&action=brief.list",
    "action=profile.list&availability=unknown", "action=profile.list&role=Bad%20Role", "action=profile.list&mode=unknown",
    "action=profile.list&city=Hyderabad&city=Mumbai", "action=profile.list&unknown=x", "action=profile.list&skill=",
    `action=brief.get&brief_id=${id}&brief_id=${id}`, "action=brief.get&brief_id=not-a-uuid", `action=brief.get&brief_id=${id}&extra=x`,
    `action=brief.providers&brief_id=${id}&brief_id=${id}`, "action=brief.providers&brief_id=not-a-uuid",
    `action=portfolio.list&profile_id=${id}&profile_id=${id}`, "action=portfolio.list&profile_id=not-a-uuid", "action=portfolio.list&extra=x",
  ];
  for (const query of invalid) {
    const response = await rawGet(query, actor.token);
    await expectError(response, 422, "validation_failed", `${query}: ${await response.clone().text()}`);
  }
});

hostedCase("profile discovery shows only eligible public available-or-limited profiles", async () => {
  const viewer = await user();
  const visible = await matchingProfile(await user({ session: false }), { availability_status: "limited" });
  const unavailable = await matchingProfile(await user({ session: false }), { availability_status: "unavailable" });
  const privateProfile = await createProfile((await user({ session: false })).id);
  const suspendedProfile = await matchingProfile(await user({ session: false }), { visibility: "suspended" });
  const pendingProfile = await matchingProfile(await user({ session: false }), { visibility: "pending" });
  const revoked = await user({ session: false });
  const revokedProfile = await matchingProfile(revoked);
  await db.from("marketplace_users").update({ verification_status: "rejected" }).eq("id", revoked.id);
  const filters = new URLSearchParams({ role: "voice-over-reader", skill: "narrator-documentary", availability: "limited", language: "Hindi", city: "Hyderabad", mode: "paid" });
  const result = await payload(await get(`profile.list&${filters}`, viewer.token));
  assert.deepEqual(result.profiles.map((row) => row.id), [visible.id]);
  assert.deepEqual((await payload(await get("profile.list&availability=unavailable", viewer.token))).profiles, []);
  for (const [blockerId, blockedId] of [[viewer.id, visible.user_id], [visible.user_id, viewer.id]]) {
    assert.equal((await db.from("blocks").insert({ blocker_id: blockerId, blocked_id: blockedId })).error, null);
    assert.deepEqual((await payload(await get(`profile.list&${filters}`, viewer.token))).profiles, []);
    await db.from("blocks").delete().eq("blocker_id", blockerId).eq("blocked_id", blockedId);
  }
  for (const profile of [privateProfile, suspendedProfile, pendingProfile, revokedProfile, unavailable]) {
    assert.equal((await payload(await get(`profile.list&city=${encodeURIComponent(profile.city)}`, viewer.token))).profiles.some((row) => row.id === profile.id), false);
  }
});

hostedCase("portfolio reads are owner-only or approved public and never reveal an invisible profile", async () => {
  const owner = await user();
  const viewer = await user();
  const pendingViewer = await user({ approved: false });
  const profile = await createPublicProfile(owner.id);
  const pending = await portfolio(profile, { title: "Pending" });
  const approved = await portfolio(profile, { title: "Approved", moderation_status: "approved", sort_order: 2 });
  const rejected = await portfolio(profile, { title: "Rejected", moderation_status: "rejected", sort_order: 1 });
  const ownerItems = await payload(await get(`portfolio.list&profile_id=${profile.id}`, owner.token));
  assert.deepEqual(ownerItems.items.map((row) => row.id).sort(), [pending.id, approved.id, rejected.id].sort());
  const publicItems = await payload(await get(`portfolio.list&profile_id=${profile.id}`, viewer.token));
  assert.deepEqual(publicItems.items.map((row) => row.id), [approved.id]);
  await expectError(await get(`portfolio.list&profile_id=${profile.id}`, pendingViewer.token), 403, "verification_required");
  const capProfile = await createPublicProfile(viewer.id);
  const capItems = Array.from({ length: 52 }, (_, index) => ({
    profile_id: capProfile.id, kind: "link", storage_path: null, external_url: `https://example.invalid/${index}`,
    title: `Synthetic cap ${index}`, description: "", rights_declared_at: "2026-01-01T00:00:00Z",
    moderation_status: "approved", sort_order: 0, created_at: "2026-01-01T00:00:00Z",
  }));
  assert.equal((await db.from("portfolio_items").insert(capItems)).error, null);
  const capped = await payload(await get(`portfolio.list&profile_id=${capProfile.id}`, viewer.token));
  assert.equal(capped.items.length, 50);
  assert.deepEqual(capped.items.map((row) => row.id), [...capped.items.map((row) => row.id)].sort().slice(0, 50));
  const write = await authenticatedDb(owner.token).from("portfolio_items").insert({
    profile_id: profile.id, kind: "link", external_url: "https://example.invalid/x", title: "Forged", rights_declared_at: new Date().toISOString(),
  });
  assert.ok(write.error);
  for (const visibility of ["private", "pending", "suspended"]) {
    await db.from("talent_profiles").update({ visibility }).eq("id", profile.id);
    assert.deepEqual((await payload(await get(`portfolio.list&profile_id=${profile.id}`, viewer.token))).items, []);
  }
  await db.from("talent_profiles").update({ visibility: "public" }).eq("id", profile.id);
  await db.from("marketplace_users").update({ suspended_at: new Date().toISOString() }).eq("id", owner.id);
  assert.deepEqual((await payload(await get(`portfolio.list&profile_id=${profile.id}`, viewer.token))).items, []);
});

hostedCase("brief list filters visible briefs and get uses safe invisible and malformed errors", async () => {
  const owner = await user();
  const viewer = await user();
  const brief = await publish(owner, { city: "Mumbai", collaborationMode: "barter", paymentChannel: null, reciprocalDeliverable: "Headshot", languages: ["Hindi"] });
  const params = new URLSearchParams({ city: "Mumbai", mode: "barter", role: "voice-over-reader", skill: "narrator-documentary", language: "Hindi" });
  const result = await payload(await get(`brief.list&${params}`, viewer.token));
  assert.ok(result.briefs.some((row) => row.id === brief.id));
  assert.equal((await payload(await get("brief.list&mode=paid&city=Mumbai", viewer.token))).briefs.some((row) => row.id === brief.id), false);
  await expectError(await get(`brief.get&brief_id=${crypto.randomUUID()}`, viewer.token), 404, "brief_not_found");
});

finalResidueSweep();
