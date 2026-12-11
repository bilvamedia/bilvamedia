import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import {
  approvedSupabaseUrl, base, call, createProfile, createPublicProfile, db, directRpc, expectError,
  fetchWithGatewayRetry, finalResidueSweep, get, hostedCase, linkedQuery, linkedQueryAsync, payload,
  seedProfileLinks, user,
} from "./marketplace-test-helpers.mjs";

const workerUrl = `${approvedSupabaseUrl}/functions/v1/marketplace-worker`;
const futureDeadline = () => new Date(Date.now() + 30 * 86_400_000).toISOString();
const skillTerms = () => ({
  deliverables: [],
  deadlines: [futureDeadline()],
  revisionLimit: 0,
  usageRights: "Learning only",
  attribution: "No credit required",
  cancellationTerms: "Cancel any time before coaching starts",
  skillExchange: {
    learningObjective: "Improve audition technique",
    timeCommitment: "45 minutes",
    feedbackFormat: "Recorded notes",
    noProductionDeliverable: true,
  },
});
const ul = (ids) => ids.length ? ids.map((id) => `'${id}'::uuid`).join(",") : "null::uuid";
// A jsonb text extraction is text, so a payload recipient must be compared against quoted uuid
// literals without the ::uuid cast — `text = uuid` has no operator and aborts the whole batch.
const ult = (ids) => ids.length ? ids.map((id) => `'${id}'`).join(",") : "null::text";

// Directly inserted queue rows have no user id in the payload, so the shared job cleanup
// cannot see them; every job this file creates is removed by id here instead.
const trackedJobs = new Set();
async function insertJob(row) {
  const { data, error } = await db.from("jobs").insert(row).select("id").single();
  assert.equal(error, null, "Synthetic job insert failed");
  trackedJobs.add(data.id);
  return data;
}
// The hosted queue is shared, so a synthetic job is pushed far into the past to make it the
// one thing claim_marketplace_job can pick next: ordered by available_at, it always wins.
async function setJob(id, rawSet) {
  const outcome = await linkedQueryAsync(`update public.jobs set ${rawSet} where id = ${id};`);
  assert.equal(outcome.status, 0, `Synthetic job update failed: ${(outcome.stderr || outcome.stdout).slice(0, 200)}`);
}
async function claimableSoon(id) {
  await setJob(id, "available_at = now() - interval '10 years'");
}
async function jobRow(id) {
  const { data, error } = await db.from("jobs").select("*").eq("id", id).single();
  assert.equal(error, null, "Synthetic job read failed");
  return data;
}
after(async () => {
  if (!trackedJobs.size) return;
  await linkedQueryAsync(`delete from public.jobs where id in (${[...trackedJobs].join(",")});`);
});

// Same scope as the trust suite's purge: reviews and corrections restrict on the member, and
// moderation_cases keep a null reporter, so nothing cascades on its own. Jobs are added here by
// payload recipient and by the dedupe prefixes only this file's RPCs mint, because a queue row
// carries no foreign key back to the synthetic member that produced it.
async function purgeAdmin({ users = [], requests = [], cases = [], jobs = [] }) {
  const reviewScope = `author_id in (${ul(users)}) or subject_user_id in (${ul(users)}) or request_id in (${ul(requests)})`;
  const jobScope = `id in (${jobs.length ? jobs.join(",") : "null"})
      or payload->>'userId' in (${ult(users)}) or payload->>'user_id' in (${ult(users)})
      or dedupe_key like 'verification_decided:%' or dedupe_key like 'verification_retention:%'
      or dedupe_key like 'portfolio_decided:%' or dedupe_key like 'report_decided:%'
      or dedupe_key like 'dispute_decided:%' or dedupe_key like 'admin:%'`;
  const outcome = await linkedQueryAsync(`
    delete from public.jobs where ${jobScope};
    delete from public.review_corrections where review_id in (select id from public.reviews where ${reviewScope})
      or requested_by in (${ul(users)});
    delete from public.review_versions where review_id in (select id from public.reviews where ${reviewScope});
    delete from public.reviews where ${reviewScope};
    delete from public.moderation_cases where reporter_id in (${ul(users)})${cases.length ? ` or id in (${ul(cases)})` : ""};
    delete from public.privacy_exports where user_id in (${ul(users)});
    delete from public.analytics_events where actor_id in (${ul(users)});
    delete from public.audit_events where actor_id in (${ul(users)});
  `);
  if (outcome.status !== 0) throw new Error(`Synthetic admin cleanup failed: ${(outcome.stderr || outcome.stdout).slice(0, 400)}`);
}

async function publishedBrief(ownerId) {
  const { data, error } = await db.from("briefs").insert({
    owner_id: ownerId, title: "Synthetic narration", description: "Narrate a synthetic documentary.",
    role_ids: ["voice-over-reader"], skill_ids: ["narrator-documentary"], deliverables: "One clean recording.",
    acceptance_criteria: "Clear audio.", deadline: "2099-12-31", city: "Hyderabad", remote: true,
    languages: ["English"], collaboration_mode: "skill_exchange", reciprocal_deliverable: null,
    budget_min: null, budget_max: null, currency: null, payment_channel: null,
    usage_rights: "Synthetic documentary", attribution: "Synthetic credit", revision_limit: 0,
    cancellation_terms: "Cancel before work begins.", visibility: "verified", status: "published",
  }).select("*").single();
  assert.equal(error, null);
  return data;
}

async function newProvider() {
  const provider = await user();
  const profile = await createPublicProfile(provider.id, {
    languages: ["English", "Hindi"], collaboration_modes: ["skill_exchange", "barter", "paid"],
  });
  await seedProfileLinks(profile.id, { roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"] });
  return Object.assign(provider, { profile });
}

async function verificationCase(userId) {
  const { data, error } = await db.from("verification_cases").insert({ user_id: userId }).select("*").single();
  assert.equal(error, null, "Synthetic verification case insert failed");
  return data;
}

async function portfolioItem(profileId, moderationStatus = "pending") {
  const { data, error } = await db.from("portfolio_items").insert({
    profile_id: profileId, kind: "link", external_url: `https://example.invalid/${randomUUID()}`,
    title: "Synthetic work sample", rights_declared_at: new Date().toISOString(),
    moderation_status: moderationStatus,
  }).select("*").single();
  assert.equal(error, null, "Synthetic portfolio insert failed");
  return data;
}

// Reaches disputed through the shipped path: accept lands on agreement_pending, both
// signatures make the request active, and open_dispute is only legal from active.
async function pairFixture({ sender, recipient, stage = "disputed" } = {}) {
  sender ??= await user();
  recipient ??= await newProvider();
  const brief = await publishedBrief(sender.id);
  const created = await payload(await call("request.create", sender.token, { briefId: brief.id, recipientUserId: recipient.id }));
  assert.equal(created.request.status, "sent", await JSON.stringify(created).slice(0, 200));
  const accepted = await payload(await call("request.transition", recipient.token,
    { requestId: created.request.id, action: "accept", expectedVersion: created.request.version }));
  if (stage === "active") return { sender, recipient, brief, request: accepted.request };
  const terms = skillTerms();
  const first = await payload(await call("agreement.sign", sender.token,
    { requestId: created.request.id, expectedVersion: accepted.request.version, terms }));
  const signed = await payload(await call("agreement.sign", recipient.token,
    { requestId: created.request.id, expectedVersion: first.requestVersion, terms }));
  const disputed = await payload(await call("request.transition", sender.token,
    { requestId: created.request.id, action: "open_dispute", expectedVersion: signed.requestVersion }));
  assert.equal(disputed.request.status, "disputed");
  return { sender, recipient, brief, request: disputed.request };
}

async function runWorker(token = process.env.SUPABASE_SERVICE_ROLE_KEY) {
  const response = await fetchWithGatewayRetry(workerUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

const adminActions = [
  ["admin.queue.list&queue=verification", "GET"],
  ["admin.verification.decide", "POST"], ["admin.verification.reset", "POST"], ["admin.portfolio.decide", "POST"],
  ["admin.report.resolve", "POST"], ["admin.dispute.resolve", "POST"], ["admin.correction.decide", "POST"],
  ["admin.content.takedown", "POST"], ["admin.message.grant", "POST"], ["admin.message.grantRevoke", "POST"],
  ["admin.user.suspend", "POST"], ["admin.job.enqueue", "POST"], ["admin.job.requeue", "POST"],
];

hostedCase("every admin action refuses an unauthenticated caller", async () => {
  for (const [action, method] of adminActions) {
    const response = await fetchWithGatewayRetry(`${base}?action=${action}`, {
      method,
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: method === "POST" ? JSON.stringify({}) : undefined,
    });
    assert.equal(response.status, 401, `${action} must require authentication`);
    assert.equal((await payload(response)).error.code, "unauthorized", `${action} must report unauthorized`);
  }
});

hostedCase("a member cannot reach a moderation queue or an admin action", async () => {
  const member = await user();
  try {
    const listed = await get("admin.queue.list&queue=verification", member.token);
    await expectError(listed, 403, "forbidden", await JSON.stringify(await listed.clone().json()));
    const decided = await call("admin.verification.decide", member.token,
      { caseId: randomUUID(), decision: "approved", reason: "" });
    await expectError(decided, 403, "forbidden", await JSON.stringify(await decided.clone().json()));
    const unknown = await get("admin.queue.list&queue=nope", (await user({ role: "moderator" })).token);
    // admin.ts:34 rejects an unknown queue name before it touches a table, so the moderator caller
    // always gets 422; accepting 200 as well would let a queue that silently listed nothing pass.
    await expectError(unknown, 422, "unknown_queue", await JSON.stringify(await unknown.clone().json()));
  } finally {
    await purgeAdmin({ users: [member.id] });
  }
});

hostedCase("moderation queues list only the rows a moderator can still act on", async () => {
  const moderator = await user({ role: "moderator" });
  const member = await user();
  const profile = await createPublicProfile(member.id, {
    languages: ["English"], collaboration_modes: ["skill_exchange", "barter", "paid"],
  });
  const pending = await verificationCase(member.id);
  const item = await portfolioItem(profile.id, "pending");
  let caseIds = [];
  try {
    const reported = await payload(await call("report.create", member.token,
      { subjectType: "profile", subjectId: profile.id, reason: "misrepresentation", details: "Synthetic report" }));
    assert.equal(reported.report.status, "open");
    caseIds = [reported.report.id];
    const queues = {};
    for (const queue of ["verification", "portfolio", "reports"]) {
      const response = await get(`admin.queue.list&queue=${queue}`, moderator.token);
      assert.equal(response.status, 200, `${queue} queue must be readable`);
      queues[queue] = (await payload(response)).items;
    }
    assert.ok(queues.verification.some((row) => row.id === pending.id), "a pending verification must be queued");
    assert.ok(queues.portfolio.some((row) => row.id === item.id), "a pending portfolio item must be queued");
    assert.ok(queues.reports.some((row) => row.id === reported.report.id), "an open report must be queued");
  } finally {
    await purgeAdmin({ users: [member.id, moderator.id], cases: caseIds });
  }
});

hostedCase("the jobs queue reads as an administrator and not as a moderator", async () => {
  const moderator = await user({ role: "moderator" });
  const admin = await user({ role: "admin" });
  try {
    const refused = await get("admin.queue.list&queue=jobs", moderator.token);
    await expectError(refused, 403, "forbidden", await JSON.stringify(await refused.clone().json()));
    const allowed = await get("admin.queue.list&queue=jobs", admin.token);
    assert.equal(allowed.status, 200, `an administrator must read the jobs queue: ${JSON.stringify(await allowed.clone().json())}`);
    assert.ok(Array.isArray((await payload(allowed)).items), "the jobs queue must answer with a list");
  } finally {
    await purgeAdmin({ users: [moderator.id, admin.id] });
  }
});

hostedCase("admin actions take their actor from the session and ignore a spoofed body", async () => {
  const moderator = await user({ role: "moderator" });
  const imposter = await user({ role: "admin" });
  const member = await user();
  const target = await verificationCase(member.id);
  try {
    const response = await call("admin.verification.decide", moderator.token, {
      caseId: target.id, decision: "approved", reason: "", actorId: imposter.id, actor: imposter.id, userId: imposter.id,
    });
    assert.equal(response.status, 200, await JSON.stringify(await response.clone().json()));
    const body = await payload(response);
    assert.equal(body.verification.status, "approved");
    // The audit row and the case both record the session member, never the body value.
    const [audit] = linkedQuery(`select actor_id from public.audit_events
      where subject_type = 'verification_case' and subject_id = '${target.id}' order by id desc limit 1;`);
    assert.equal(audit.actor_id, moderator.id, "the audit actor must be the session member");
    const stored = await db.from("verification_cases").select("reviewed_by").eq("id", target.id).single();
    assert.equal(stored.data.reviewed_by, moderator.id, "the case must record the session moderator");
    assert.notEqual(stored.data.reviewed_by, imposter.id);
    // A body key the RPC does not know is refused outright rather than trusted.
    const unknownKey = await directRpc("marketplace_report_resolve", moderator.id,
      { caseId: randomUUID(), status: "resolved", resolution: "Synthetic closure", actorId: imposter.id });
    assert.ok(unknownKey.error?.message.startsWith("invalid_submission"),
      `an unexpected payload key must be rejected, got ${JSON.stringify(unknownKey.error)}`);
  } finally {
    await purgeAdmin({ users: [member.id, moderator.id, imposter.id] });
  }
});

hostedCase("a rejected verification stays locked until a moderator resets it", async () => {
  const moderator = await user({ role: "moderator" });
  const member = await user();
  // marketplace_verification_create gates on the profile before it reads the case, so a member
  // without one answers profile_required and never reaches the lock this test is about.
  await createProfile(member.id);
  const target = await verificationCase(member.id);
  try {
    const reasonless = await call("admin.verification.decide", moderator.token,
      { caseId: target.id, decision: "rejected", reason: "" });
    await expectError(reasonless, 422, "validation_failed", await JSON.stringify(await reasonless.clone().json()));
    const rejected = await call("admin.verification.decide", moderator.token,
      { caseId: target.id, decision: "rejected", reason: "The evidence did not match the account" });
    assert.equal(rejected.status, 200, await JSON.stringify(await rejected.clone().json()));
    assert.equal((await payload(rejected)).verification.rejectionReason.length > 0, true);
    const again = await call("admin.verification.decide", moderator.token,
      { caseId: target.id, decision: "approved", reason: "" });
    await expectError(again, 409, "invalid_transition", await JSON.stringify(await again.clone().json()));
    const retried = await call("verification.create", member.token, {});
    await expectError(retried, 409, "verification_locked", await JSON.stringify(await retried.clone().json()));
    const reset = await call("admin.verification.reset", moderator.token,
      { caseId: target.id, reason: "The member supplied a fresh document" });
    assert.equal(reset.status, 200, await JSON.stringify(await reset.clone().json()));
    const status = await db.from("marketplace_users").select("verification_status").eq("id", member.id).single();
    assert.equal(status.data.verification_status, "pending", "a reset must reopen the member's status");
  } finally {
    await purgeAdmin({ users: [member.id, moderator.id] });
  }
});

hostedCase("a rejected portfolio item with no approved work returns the profile to private", async () => {
  const moderator = await user({ role: "moderator" });
  const member = await user();
  const profile = await createPublicProfile(member.id, {
    languages: ["English"], collaboration_modes: ["skill_exchange", "barter", "paid"],
  });
  const item = await portfolioItem(profile.id, "pending");
  try {
    const decided = await call("admin.portfolio.decide", moderator.token,
      { itemId: item.id, decision: "rejected", reason: "The rights declaration was incomplete" });
    assert.equal(decided.status, 200, await JSON.stringify(await decided.clone().json()));
    assert.equal((await payload(decided)).item.moderationStatus, "rejected");
    const stored = await db.from("talent_profiles").select("visibility").eq("id", profile.id).single();
    assert.equal(stored.data.visibility, "private", "a profile without approved work must leave the public wall");
    const [job] = linkedQuery(`select dedupe_key, status from public.jobs
      where type = 'notification' and payload->>'userId' = '${member.id}' and payload->>'type' = 'portfolio_decided';`);
    assert.equal(job.dedupe_key, `portfolio_decided:${item.id}:rejected`);
  } finally {
    await purgeAdmin({ users: [member.id, moderator.id] });
  }
});

hostedCase("resolving a report closes it once and notifies the reporter", async () => {
  const moderator = await user({ role: "moderator" });
  const member = await user();
  const profile = await createPublicProfile(member.id, {
    languages: ["English"], collaboration_modes: ["skill_exchange", "barter", "paid"],
  });
  let caseIds = [];
  try {
    const reported = await payload(await call("report.create", member.token,
      { subjectType: "profile", subjectId: profile.id, reason: "misrepresentation", details: "Synthetic report" }));
    caseIds = [reported.report.id];
    const short = await call("admin.report.resolve", moderator.token, { caseId: reported.report.id, status: "resolved", resolution: "no" });
    await expectError(short, 422, "validation_failed", await JSON.stringify(await short.clone().json()));
    const resolved = await call("admin.report.resolve", moderator.token,
      { caseId: reported.report.id, status: "resolved", resolution: "The claim was checked and addressed" });
    assert.equal(resolved.status, 200, await JSON.stringify(await resolved.clone().json()));
    assert.equal((await payload(resolved)).report.status, "resolved");
    const closed = await call("admin.report.resolve", moderator.token,
      { caseId: reported.report.id, status: "dismissed", resolution: "A second closure attempt" });
    await expectError(closed, 409, "invalid_transition", await JSON.stringify(await closed.clone().json()));
    const [job] = linkedQuery(`select dedupe_key from public.jobs
      where type = 'notification' and payload->>'type' = 'report_decided' and payload->>'userId' = '${member.id}';`);
    assert.equal(job.dedupe_key, `report_decided:${reported.report.id}`);
  } finally {
    await purgeAdmin({ users: [member.id, moderator.id], cases: caseIds });
  }
});

hostedCase("dispute resolution honours the version and returns the request to its prior state", async () => {
  const moderator = await user({ role: "moderator" });
  const fixture = await pairFixture({ stage: "disputed" });
  const track = { users: [fixture.sender.id, fixture.recipient.id, moderator.id], requests: [fixture.request.id] };
  let jobs = [];
  try {
    const stale = await call("admin.dispute.resolve", moderator.token,
      { requestId: fixture.request.id, outcome: "resume", resolution: "The parties were told to finish the work", expectedVersion: fixture.request.version + 5 });
    await expectError(stale, 409, "version_conflict", await JSON.stringify(await stale.clone().json()));
    const resumed = await call("admin.dispute.resolve", moderator.token,
      { requestId: fixture.request.id, outcome: "resume", resolution: "The parties were told to finish the work", expectedVersion: fixture.request.version });
    assert.equal(resumed.status, 200, await JSON.stringify(await resumed.clone().json()));
    const body = await payload(resumed);
    assert.equal(body.request.status, "active", "a resumed dispute returns to the disputed_from state");
    const stored = await db.from("requests").select("disputed_from,version").eq("id", fixture.request.id).single();
    assert.equal(stored.data.disputed_from, null, "resolving must clear the dispute marker");
    assert.equal(stored.data.version, fixture.request.version + 1);
    const stillOpen = await call("admin.dispute.resolve", moderator.token,
      { requestId: fixture.request.id, outcome: "cancel", resolution: "A second resolution attempt", expectedVersion: stored.data.version });
    await expectError(stillOpen, 409, "invalid_transition", await JSON.stringify(await stillOpen.clone().json()));
    const rows = linkedQuery(`select dedupe_key from public.jobs
      where type = 'notification' and payload->>'type' = 'dispute_decided' and dedupe_key like 'dispute_decided:${fixture.request.id}:%'
      order by dedupe_key;`);
    assert.equal(rows.length, 2, "both parties are notified once each");
    jobs = linkedQuery(`select id from public.jobs where dedupe_key like 'dispute_decided:${fixture.request.id}:%'`).map((row) => row.id);
    for (const id of jobs) trackedJobs.delete(id);
  } finally {
    await purgeAdmin({ ...track, jobs });
  }
});

hostedCase("a moderator cannot finish another member's collaboration", async () => {
  const moderator = await user({ role: "moderator" });
  const fixture = await pairFixture({ stage: "active" });
  try {
    const response = await call("request.complete", moderator.token,
      { requestId: fixture.request.id, expectedVersion: fixture.request.version });
    await expectError(response, 403, "forbidden", await JSON.stringify(await response.clone().json()));
  } finally {
    await purgeAdmin({ users: [fixture.sender.id, fixture.recipient.id, moderator.id], requests: [fixture.request.id] });
  }
});

hostedCase("administrator-only actions reject a plain moderator", async () => {
  const moderator = await user({ role: "moderator" });
  const member = await user();
  try {
    const grant = await call("admin.message.grant", moderator.token,
      { caseId: randomUUID(), moderatorId: moderator.id, scope: "message", reason: "Synthetic review", expiresInMinutes: 30 });
    await expectError(grant, 403, "forbidden", await JSON.stringify(await grant.clone().json()));
    const suspend = await call("admin.user.suspend", moderator.token, { userId: member.id, reason: "Synthetic suspension" });
    await expectError(suspend, 403, "forbidden", await JSON.stringify(await suspend.clone().json()));
    const enqueue = await call("admin.job.enqueue", moderator.token,
      { userId: member.id, type: "admin_note", title: "Hello", body: "A synthetic notice", link: "/talent/profile" });
    await expectError(enqueue, 403, "forbidden", await JSON.stringify(await enqueue.clone().json()));
    const stored = await db.from("marketplace_users").select("suspended_at").eq("id", member.id).single();
    assert.equal(stored.data.suspended_at, null, "a refused suspension must not touch the account");
  } finally {
    await purgeAdmin({ users: [member.id, moderator.id] });
  }
});

hostedCase("an administrator suspends an account and the member's session stops working", async () => {
  const admin = await user({ role: "admin" });
  const member = await user();
  try {
    const response = await call("admin.user.suspend", admin.token, { userId: member.id, reason: "Repeated synthetic abuse" });
    assert.equal(response.status, 200, await JSON.stringify(await response.clone().json()));
    const stored = await db.from("marketplace_users").select("suspended_at,sessions_revoked_at").eq("id", member.id).single();
    assert.ok(stored.data.suspended_at, "suspension must be recorded");
    assert.ok(stored.data.sessions_revoked_at, "suspension must revoke sessions");
    const blocked = await get("profile.me", member.token);
    await expectError(blocked, 403, "account_suspended", await JSON.stringify(await blocked.clone().json()));
    const self = await call("admin.user.suspend", admin.token, { userId: admin.id, reason: "An admin cannot suspend themself" });
    await expectError(self, 404, "not_found", await JSON.stringify(await self.clone().json()));
  } finally {
    await purgeAdmin({ users: [admin.id, member.id] });
  }
});

hostedCase("an administrator notice is queued as a job and delivered once", async () => {
  const admin = await user({ role: "admin" });
  const member = await user();
  try {
    const key = randomUUID();
    const notice = { userId: member.id, type: "admin_note", title: "Synthetic notice", body: "A moderator posted a marketplace notice.", link: "/talent/profile" };
    const response = await call("admin.job.enqueue", admin.token, notice, key);
    assert.equal(response.status, 202, await JSON.stringify(await response.clone().json()));
    const job = (await payload(response)).job;
    assert.equal(job.status, "pending");
    assert.equal(job.type, "notification");
    const [queued] = linkedQuery(`select dedupe_key from public.jobs where id = ${job.id};`);
    assert.equal(queued.dedupe_key, `admin:${job.id}`, "the queue row must carry its own dedupe key");
    await claimableSoon(job.id);
    const replay = await call("admin.job.enqueue", admin.token, notice, key);
    assert.equal(replay.status, 202, "the same idempotency key must replay the same job");
    assert.equal((await payload(replay)).job.id, job.id);
    const run = await runWorker();
    assert.equal(run.status, 200, JSON.stringify(run.body));
    assert.ok(run.body.processed.some((entry) => entry.id === job.id && entry.status === "done"), JSON.stringify(run.body));
    const rows = linkedQuery(`select count(*)::int as count from public.notifications where dedupe_key = 'admin:${job.id}';`);
    assert.equal(rows[0].count, 1, "the replay must not deliver twice");
    assert.equal((await jobRow(job.id)).status, "done");
  } finally {
    await purgeAdmin({ users: [admin.id, member.id] });
  }
});

hostedCase("the worker refuses a caller that is not the service principal", async () => {
  const member = await user();
  const anon = process.env.VITE_SUPABASE_ANON_KEY;
  try {
    // Two guards, deliberately in this order: the platform's JWT check rejects a caller with no
    // credential at all (t12-r4-jwtflip.log B1: UNAUTHORIZED_NO_AUTH_HEADER), and the function's own
    // bearer comparison rejects a signed-in caller that is not the service principal (B3).
    const bare = await fetchWithGatewayRetry(workerUrl, { method: "POST", body: "{}" });
    assert.equal(bare.status, 401, "a caller with no credential must not reach the worker");
    for (const token of [member.token, anon]) {
      const response = await fetchWithGatewayRetry(workerUrl, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}",
      });
      assert.equal(response.status, 401, "the worker must reject a non-service caller");
      assert.equal((await response.json()).ok, false);
    }
    const health = await fetchWithGatewayRetry(`${workerUrl}?action=health`, { headers: { Authorization: `Bearer ${anon}` } });
    assert.equal(health.status, 200, "the worker must report its health");
    assert.equal((await health.json()).service, "takeok-marketplace-worker");
    const unverifiedHealth = await fetchWithGatewayRetry(`${workerUrl}?action=health`);
    assert.equal(unverifiedHealth.status, 401, "the health route sits behind the platform's JWT check too");
  } finally {
    await purgeAdmin({ users: [member.id] });
  }
});

hostedCase("job claims are bound to their lock token", async () => {
  const member = await user();
  const job = await insertJob({
    type: "notification",
    payload: { userId: member.id, type: "admin_note", title: "Synthetic", body: "A synthetic notice", link: "/talent/profile" },
  });
  await claimableSoon(job.id);
  try {
    const token = randomUUID();
    const claim = await db.rpc("claim_marketplace_job", { p_token: token });
    assert.equal(claim.error, null, JSON.stringify(claim.error));
    assert.equal(claim.data.id, job.id, "the overdue job must be the claimable one");
    assert.equal(claim.data.lock_token, token);
    assert.equal(claim.data.attempts, 1, "a claim charges one attempt");
    const during = await db.rpc("claim_marketplace_job", { p_token: randomUUID() });
    assert.notEqual(during.data?.id, job.id, "a freshly locked job must not be handed to a second worker");
    const wrong = await db.rpc("complete_marketplace_job", { p_id: job.id, p_token: randomUUID() });
    assert.equal(wrong.error, null, JSON.stringify(wrong.error));
    assert.equal(wrong.data, false, "a foreign token must not complete the job");
    const held = await jobRow(job.id);
    assert.equal(held.status, "running", "a refused completion must preserve the lock");
    assert.equal(held.lock_token, token);
    const reOwned = await db.rpc("defer_marketplace_job", { p_id: job.id, p_token: token, p_available_at: new Date(Date.now() + 120_000).toISOString() });
    assert.equal(reOwned.data, true, "the owner may defer its own job");
    const deferred = await jobRow(job.id);
    assert.equal(deferred.status, "pending");
    assert.equal(deferred.attempts, 0, "a deferral reverses the claim's attempt");
    assert.equal(deferred.lock_token, null);
    const past = await db.rpc("defer_marketplace_job", { p_id: job.id, p_token: token, p_available_at: new Date(Date.now() - 60_000).toISOString() });
    assert.ok(past.error?.message.startsWith("invalid_submission"), JSON.stringify(past.error));
  } finally {
    await purgeAdmin({ users: [member.id] });
  }
});

hostedCase("a stale running lock is recovered and two claims never share a job", async () => {
  const member = await user();
  const job = await insertJob({
    type: "notification",
    payload: { userId: member.id, type: "admin_note", title: "Synthetic", body: "A synthetic notice", link: "/talent/profile" },
  });
  await claimableSoon(job.id);
  try {
    const first = randomUUID();
    assert.equal((await db.rpc("claim_marketplace_job", { p_token: first })).data.id, job.id);
    await setJob(job.id, "locked_at = now() - interval '11 minutes'");
    const second = randomUUID();
    const recovered = await db.rpc("claim_marketplace_job", { p_token: second });
    assert.equal(recovered.error, null, JSON.stringify(recovered.error));
    assert.equal(recovered.data.id, job.id, "a stale lock must be claimable");
    assert.equal(recovered.data.lock_token, second, "the recovery must take the new token");
    assert.equal(recovered.data.attempts, 2);
    // Recovery rotates ownership, so the displaced token has to be dead for every transition, not just
    // for the next claim: 0011_jobs_worker.sql:81/98/111 each require lock_token = p_token on a running
    // row. Without this the suite would only prove a never-issued token is refused.
    const staleComplete = await db.rpc("complete_marketplace_job", { p_id: job.id, p_token: first });
    assert.equal(staleComplete.error, null, JSON.stringify(staleComplete.error));
    assert.equal(staleComplete.data, false, "a displaced token must not complete a job it no longer owns");
    const staleFail = await db.rpc("fail_marketplace_job",
      { p_id: job.id, p_token: first, p_error_type: "upload_failed" });
    assert.equal(staleFail.error, null, JSON.stringify(staleFail.error));
    assert.equal(staleFail.data, false, "a displaced token must not fail or reschedule a job it no longer owns");
    const held = await jobRow(job.id);
    assert.equal(held.status, "running", "a rejected transition must leave the job owned, not pending");
    assert.equal(held.lock_token, second, "a rejected transition must leave the live lock intact");
    assert.equal(held.attempts, 2);
    assert.equal(held.last_error, null, "a rejected fail call must not even record an error code");
    await setJob(job.id, "status = 'pending', attempts = 0, locked_at = null, lock_token = null, available_at = now() - interval '10 years'");
    const concurrent = await Promise.all([
      db.rpc("claim_marketplace_job", { p_token: randomUUID() }),
      db.rpc("claim_marketplace_job", { p_token: randomUUID() }),
    ]);
    const ids = concurrent.map((result) => result.data?.id ?? null).filter((id) => id !== null);
    assert.equal(ids.length, new Set(ids).size, "SKIP_LOCKED must not hand one job to two workers");
    // Two nulls satisfy the set check vacuously, and this row was just forced ten years overdue, so one
    // of the two claims has to have taken it: that is the single-delivery property the case is for.
    assert.equal(ids.filter((id) => id === job.id).length, 1, "the overdue job must reach exactly one of the two workers");
    for (const id of ids) await setJob(id, "status = 'pending', attempts = 0, locked_at = null, lock_token = null");
  } finally {
    await purgeAdmin({ users: [member.id] });
  }
});

hostedCase("a failing job stores only a sanitised error and terminates on the fifth attempt", async () => {
  const member = await user();
  const job = await insertJob({ type: "notification", payload: { userId: member.id } });
  await claimableSoon(job.id);
  try {
    const token = randomUUID();
    await db.rpc("claim_marketplace_job", { p_token: token });
    const leaked = await db.rpc("fail_marketplace_job",
      { p_id: job.id, p_token: token, p_error_type: "secret_sk_live_123456:Authorization Bearer abc" });
    assert.equal(leaked.data, true);
    const stored = await jobRow(job.id);
    assert.equal(stored.last_error, "unknown_error", "a free-text error must never be stored");
    assert.equal(String(stored.last_error).includes("secret"), false);
    assert.equal(stored.status, "pending");
    assert.equal(stored.lock_token, null);
    await setJob(job.id, `status = 'running', attempts = 5, locked_at = now(), lock_token = '${token}', available_at = now() - interval '10 years'`);
    const terminal = await db.rpc("fail_marketplace_job", { p_id: job.id, p_token: token, p_error_type: "upload_failed" });
    assert.equal(terminal.data, true);
    const failed = await jobRow(job.id);
    assert.equal(failed.status, "failed", "the fifth attempt must terminate the job");
    assert.equal(failed.attempts, 5);
    assert.equal(failed.last_error, "upload_failed");
    assert.equal(failed.lock_token, null);
    const requeueDenied = await directRpc("marketplace_admin_job_requeue", member.id, { jobId: job.id });
    assert.ok(requeueDenied.error?.message.startsWith("forbidden"), JSON.stringify(requeueDenied.error));
    const admin = await user({ role: "admin" });
    const requeued = await directRpc("marketplace_admin_job_requeue", admin.id, { jobId: job.id });
    assert.equal(requeued.error, null, JSON.stringify(requeued.error));
    assert.equal(requeued.data.status, 200);
    // The envelope's http status lives on data, not on body: body carries {ok, job} for every
    // admin mutation (0011_jobs_worker.sql:661), so an assertion on body.status could never pass.
    assert.equal(requeued.data.body.ok, true);
    assert.equal(requeued.data.body.job.id, job.id);
    const ready = await jobRow(job.id);
    assert.equal(ready.status, "pending");
    assert.equal(ready.attempts, 0);
    assert.equal(ready.last_error, null);
    const notFailed = await directRpc("marketplace_admin_job_requeue", admin.id, { jobId: job.id });
    assert.ok(notFailed.error?.message.startsWith("invalid_transition"), JSON.stringify(notFailed.error));
    const hostile = await directRpc("marketplace_admin_job_requeue", admin.id, { jobId: -7 });
    assert.ok(hostile.error?.message.startsWith("invalid_submission"), JSON.stringify(hostile.error));
  } finally {
    await purgeAdmin({ users: [member.id] });
  }
});

hostedCase("the worker defers a retention job instead of deleting early", async () => {
  const member = await user();
  const deadline = new Date(Date.now() + 45_000).toISOString();
  const job = await insertJob({
    type: "retention_delete",
    payload: { bucket: "verification-private", path: `${member.id}/synthetic-not-yet.png`, deleteAfter: deadline },
  });
  await claimableSoon(job.id);
  try {
    const first = await runWorker();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.ok(first.body.processed.some((entry) => entry.id === job.id && entry.status === "rescheduled"),
      `the retention job must be rescheduled, got ${JSON.stringify(first.body)}`);
    const held = await jobRow(job.id);
    assert.equal(held.status, "pending", "an undeleted retention object must stay queued");
    assert.equal(held.attempts, 0, "waiting must not consume retries");
    assert.equal(new Date(held.available_at).getTime(), new Date(deadline).getTime(), "the deadline must be preserved exactly");
    const due = new Date(Date.now() - 1000).toISOString();
    await setJob(job.id, `payload = '{"bucket":"verification-private","path":"${member.id}/synthetic-not-yet.png","deleteAfter":"${due}"}'::jsonb, available_at = now() - interval '10 years'`);
    const second = await runWorker();
    assert.ok(second.body.processed.some((entry) => entry.id === job.id && entry.status === "done"),
      `a due retention job must complete, got ${JSON.stringify(second.body)}`);
    assert.equal((await jobRow(job.id)).status, "done");
  } finally {
    await purgeAdmin({ users: [member.id] });
  }
});

hostedCase("notification delivery suppresses a deleting account and deduplicates a retry", async () => {
  const member = await user();
  const deleting = await user();
  const payloadValue = (userId) => ({ userId, type: "admin_note", title: "Synthetic", body: "A synthetic notice", link: "/talent/profile" });
  try {
    const ok = await db.rpc("marketplace_worker_notification_insert",
      { p_payload: payloadValue(member.id), p_dedupe_key: `admin:sweep:${member.id}` });
    assert.equal(ok.data, true, JSON.stringify(ok.error));
    const retry = await db.rpc("marketplace_worker_notification_insert",
      { p_payload: payloadValue(member.id), p_dedupe_key: `admin:sweep:${member.id}` });
    assert.equal(retry.data, true, "a replay is accepted without duplicating the row");
    const rows = linkedQuery(`select count(*)::int as count from public.notifications where dedupe_key = 'admin:sweep:${member.id}';`);
    assert.equal(rows[0].count, 1, "the same dedupe key must deliver once");
    const marked = await linkedQueryAsync(`update public.marketplace_users set deletion_requested_at = now() where id = '${deleting.id}';`);
    assert.equal(marked.status, 0);
    const suppressed = await db.rpc("marketplace_worker_notification_insert",
      { p_payload: payloadValue(deleting.id), p_dedupe_key: `admin:sweep:${deleting.id}` });
    assert.equal(suppressed.data, false, "a deleting account must not be notified");
    const hostile = await db.rpc("marketplace_worker_notification_insert",
      { p_payload: { userId: member.id, type: "Bad Type", title: "x", body: "y", link: "https://example.invalid" }, p_dedupe_key: "admin:bad" });
    assert.ok(hostile.error?.message.startsWith("invalid_submission"), JSON.stringify(hostile.error));
  } finally {
    await purgeAdmin({ users: [member.id, deleting.id] });
  }
});

hostedCase("privacy export claiming is single-owner and records only a code on failure", async () => {
  const member = await user();
  const other = await user();
  const deleting = await user();
  const exportId = randomUUID();
  const otherId = randomUUID();
  const deletingId = randomUUID();
  try {
    // one_active_privacy_export allows a single pending/running row per member, so the second
    // independent claim must belong to a second account rather than to the same one.
    for (const [id, userId] of [[exportId, member.id], [otherId, other.id], [deletingId, deleting.id]]) {
      const inserted = await linkedQueryAsync(`insert into public.privacy_exports (id, user_id, storage_path)
        values ('${id}', '${userId}', 'users/${userId}/export-${id}.json');`);
      assert.equal(inserted.status, 0, `Synthetic export insert failed: ${(inserted.stderr || "").slice(0, 200)}`);
    }
    const begun = await db.rpc("marketplace_privacy_export_begin", { p_export_id: exportId });
    assert.equal(begun.error, null, JSON.stringify(begun.error));
    assert.equal(begun.data.status, "running", "a claimed export must move to running");
    const second = await db.rpc("marketplace_privacy_export_begin", { p_export_id: otherId });
    assert.equal(second.data.status, "running", "a second pending export is claimable on its own");
    const finished = await db.rpc("marketplace_privacy_export_finish", { p_export_id: exportId });
    assert.equal(finished.data.status, "ready");
    assert.ok(new Date(finished.data.expires_at).getTime() > Date.now() + 6 * 86_400_000, "a ready export lasts a week");
    const requeue = await db.rpc("marketplace_privacy_export_begin", { p_export_id: exportId });
    assert.equal(requeue.data.skipped, true, "a finished export is never re-claimed");
    const badType = await db.rpc("marketplace_privacy_export_finish", { p_export_id: otherId, p_error_type: "SecretKey leaked" });
    assert.ok(badType.error?.message.startsWith("invalid_submission"), JSON.stringify(badType.error));
    const failed = await db.rpc("marketplace_privacy_export_finish", { p_export_id: otherId, p_error_type: "storage_upload_failed" });
    assert.equal(failed.data.status, "failed");
    assert.equal(failed.data.error_type, "storage_upload_failed");
    const marked = await linkedQueryAsync(`update public.marketplace_users set deletion_requested_at = now() where id = '${deleting.id}';`);
    assert.equal(marked.status, 0);
    const withdrawn = await db.rpc("marketplace_privacy_export_finish", { p_export_id: deletingId });
    assert.equal(withdrawn.data.status, "expired", "a deletion in flight expires the export instead of publishing it");
    const missing = await db.rpc("marketplace_privacy_export_begin", { p_export_id: randomUUID() });
    assert.ok(missing.error?.message.startsWith("export_not_found"), JSON.stringify(missing.error));
  } finally {
    await purgeAdmin({ users: [member.id, other.id, deleting.id] });
  }
});

hostedCase("the scheduler refuses to run without its Vault secrets", async () => {
  const outcome = await linkedQueryAsync("select public.marketplace_schedule_worker();");
  assert.notEqual(outcome.status, 0, "the guard must reject an unconfigured schedule");
  assert.match(`${outcome.stdout}${outcome.stderr}`, /worker_secrets_missing/);
  const [jobs] = linkedQuery("select count(*)::int as count from cron.job;");
  assert.equal(jobs.count, 0, "no cron job may exist for the marketplace worker");
});

hostedCase("anon and authenticated cannot execute any revoked marketplace function", async () => {
  const names = [
    // Task 11A's privacy and moderation RPCs (0010_privacy.sql revoke block).
    "marketplace_validate_empty_payload", "marketplace_validate_deletion_confirm_payload",
    "marketplace_validate_content_takedown_payload", "marketplace_validate_message_grant_payload",
    "marketplace_validate_message_grant_revoke_payload", "marketplace_validate_deletion_finalize_payload",
    "marketplace_account_deletion_request", "marketplace_account_deletion_cancel",
    "marketplace_privacy_export_request", "marketplace_content_takedown", "marketplace_message_grant",
    "marketplace_message_grant_revoke", "marketplace_account_deletion_finalize", "marketplace_expire_privacy_exports",
    // Task 12's worker and moderation RPCs (0011_jobs_worker.sql revoke block).
    "claim_marketplace_job", "complete_marketplace_job", "defer_marketplace_job", "fail_marketplace_job",
    "marketplace_validate_notification_payload", "marketplace_validate_verification_decide_payload",
    "marketplace_validate_verification_reset_payload", "marketplace_validate_portfolio_decide_payload",
    "marketplace_validate_report_resolve_payload", "marketplace_validate_dispute_resolve_payload",
    "marketplace_validate_user_suspend_payload", "marketplace_validate_job_requeue_payload",
    "marketplace_worker_notification_insert", "marketplace_privacy_export_begin", "marketplace_privacy_export_finish",
    "marketplace_verification_decide", "marketplace_verification_reset", "marketplace_portfolio_decide",
    "marketplace_report_resolve", "marketplace_admin_dispute_resolve", "marketplace_user_suspend",
    "marketplace_admin_notification_create", "marketplace_admin_job_requeue", "marketplace_schedule_worker",
    // Task 21's aggregate read (0014_marketplace_stats.sql revoke block).
    "marketplace_stats",
  ];
  const nameList = names.map((name) => `'${name}'`).join(",");
  // The catalog relation is pg_proc, so the columns are prosecdef and proconfig; `set search_path = ''`
  // is stored as the array element search_path="" (measured in t12-r3-grantprobe.log and re-measured per run).
  const [tally] = linkedQuery(`
    with candidates as (
      select p.oid, p.proname, p.pronargs, p.oid::regprocedure::text as signature, p.prosecdef, p.proconfig
      from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = any(array[${nameList}])
    )
    select count(*)::int as considered,
      count(*) filter (where has_function_privilege('anon', oid, 'execute')) as anon_executable,
      count(*) filter (where has_function_privilege('authenticated', oid, 'execute')) as authenticated_executable,
      count(*) filter (where pg_catalog.has_function_privilege('service_role', oid, 'execute') is not true) as service_role_blocked,
      count(*) filter (where prosecdef is not true) as not_security_definer,
      count(*) filter (where coalesce(array_to_string(proconfig, ','), 'none') <> 'search_path=""') as unsealed_search_path
    from candidates;
  `);
  assert.equal(tally.considered, names.length, `every revoked function must exist, found ${tally.considered}`);
  assert.equal(tally.anon_executable, 0, "anon must hold no execute grant");
  assert.equal(tally.authenticated_executable, 0, "authenticated must hold no execute grant");
  assert.equal(tally.service_role_blocked, 0, "service_role must be able to execute every RPC");
  assert.equal(tally.not_security_definer, 0, "every RPC must be security definer");
  assert.equal(tally.unsealed_search_path, 0, "every RPC must pin search_path");
  for (const role of ["anon", "authenticated"]) {
    const attempted = await linkedQueryAsync(`set role ${role};
do $$
declare v_name text; v_args text; v_total integer := 0; v_denied integer := 0;
begin
  for v_name, v_args in
    select p.proname, coalesce((select string_agg('null', ', ') from generate_series(1, p.pronargs)), '')
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = any(array[${nameList}])
  loop
    v_total := v_total + 1;
    begin
      execute 'select public.' || v_name || '(' || v_args || ')';
    exception when insufficient_privilege then
      v_denied := v_denied + 1;
    end;
  end loop;
  if v_total <> ${names.length} or v_denied <> v_total then
    raise exception 'not_all_denied:%/%', v_denied, v_total;
  end if;
end;
$$;`);
    assert.equal(attempted.status, 0, `${role} invocation tally failed: ${(attempted.stderr || attempted.stdout).slice(0, 300)}`);
    const verbatim = await linkedQueryAsync(`set role ${role}; select public.marketplace_schedule_worker();`);
    assert.notEqual(verbatim.status, 0, `${role} must not be able to call the scheduler`);
    assert.match(`${verbatim.stdout}${verbatim.stderr}`, /permission denied for function/);
  }
  const anonRpc = await anonymousCall("marketplace_verification_decide", { p_case_id: randomUUID(), p_decision: "approved" });
  assert.notEqual(anonRpc.status, 200, "anon must not reach a moderation RPC");
  assert.ok(["PGRST202", "42501"].includes(String(anonRpc.error?.code)),
    `anon must be refused before any row is touched, got ${anonRpc.status} ${JSON.stringify(anonRpc.error)}`);
});

hostedCase("admin.stats aggregates the marketplace for a moderator and refuses everyone else", async () => {
  const moderator = await user({ role: "moderator" });
  const member = await user({});
  // The pending arm of the membership tally only proves anything if a pending row exists: `user` defaults to
  // an approved account, so this case has to create the third fixture rather than assume one was left over.
  await user({ approved: false });
  const response = await get("admin.stats", moderator.token);
  assert.equal(response.status, 200, `stats must load, got ${response.status} ${JSON.stringify(await response.clone().json().catch(() => null))}`);
  const stats = await response.json();
  // The browser client rejects any 200 whose payload omits ok (marketplace/lib/api.ts), so a bare
  // aggregate object would render as "The request failed" on the admin console while still passing
  // every field assertion below. Pin the envelope the client actually reads.
  assert.equal(stats.ok, true, `stats must carry the ok envelope, got ${JSON.stringify(Object.keys(stats))}`);
  for (const section of ["members", "profiles", "verification", "briefs", "requests", "portfolio", "moderation", "jobs", "growth", "reviews"]) {
    assert.ok(stats[section], `the ${section} section must be present`);
  }
  // The hosted project is shared, so the contract is the arithmetic and not a fixed number: every
  // status tally has to add back up to its own total, and the three fixtures this case just created
  // have to be inside members.total.
  assert.ok(Number.isInteger(stats.members.total) && stats.members.total >= 3,
    `members.total must include the fixtures, got ${stats.members.total}`);
  const byStatus = stats.members.byVerificationStatus;
  assert.equal(byStatus.pending + byStatus.approved + byStatus.rejected, stats.members.total,
    "verification tallies must partition the membership table");
  assert.ok(byStatus.approved >= 1 && byStatus.pending >= 1,
    `both fixture states must be counted, got ${JSON.stringify(byStatus)}`);
  assert.ok(stats.growth.last7 <= stats.growth.last30 && stats.growth.last30 <= stats.members.total,
    `growth windows must nest, got ${JSON.stringify(stats.growth)}`);
  const requestTotal = Object.values(stats.requests.byStatus).reduce((sum, n) => sum + n, 0);
  assert.equal(requestTotal, stats.requests.total, "request tallies must partition the requests table");
  const portfolioTotal = Object.values(stats.portfolio.byKind).reduce((sum, n) => sum + n, 0);
  assert.equal(portfolioTotal, stats.portfolio.total, "portfolio kind tallies must partition the items");
  assert.ok(Array.isArray(stats.profiles.byRole) && Array.isArray(stats.profiles.byCity),
    "published listings must break down by role and city");
  assert.ok(stats.profiles.byRole.every((row) => typeof row.role === "string" && Number.isInteger(row.count)),
    "each role row must carry a label and a count");
  await expectError(await get("admin.stats", member.token), 403, "forbidden");
  await expectError(await get("admin.stats", null), 401, "unauthorized");
});

async function anonymousCall(rpc, args) {
  const response = await fetchWithGatewayRetry(
    `${approvedSupabaseUrl}/rest/v1/rpc/${rpc}`, {
      method: "POST",
      headers: {
        apikey: process.env.VITE_SUPABASE_ANON_KEY,
        Authorization: `Bearer ${process.env.VITE_SUPABASE_ANON_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
    });
  return { status: response.status, error: response.status === 200 ? null : await response.json().catch(() => ({})) };
}

finalResidueSweep();
