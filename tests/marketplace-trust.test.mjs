import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createServer } from "vite";
import {
  base, call, createProfile, createPublicProfile, db, directRpc, expectError, fetchWithGatewayRetry,
  finalResidueSweep, get, hostedCase, linkedQuery, linkedQueryAsync, payload, seedProfileLinks, user,
} from "./marketplace-test-helpers.mjs";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const {
  reviewCreateInputSchema, reviewCorrectionInputSchema, reportCreateInputSchema, blockWriteInputSchema,
} = await vite.ssrLoadModule("/marketplace/schemas.ts");
after(() => vite.close());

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

// Task 11 owns reviews, review_versions, review_corrections, moderation_cases, the blocks its
// own tests create, and the actor-keyed analytics its functions write; the shared cleanup only
// knows Task 10 tables.
async function purgeTrust({ users = [], requests = [], cases = [], corrections = [], blocks = [] }) {
  const jobKeys = [
    ...cases.map((id) => `dedupe_key like 'report_received:${id}:%'`),
    ...corrections.map((id) => `dedupe_key like 'review_correction:${id}:%' or dedupe_key = 'review_correction_decided:${id}'`),
  ];
  const blockPairs = blocks.map(([blocker, blocked]) => `('${blocker}'::uuid,'${blocked}'::uuid)`).join(",");
  const reviewScope = `author_id in (${ul(users)}) or subject_user_id in (${ul(users)}) or request_id in (${ul(requests)})`;
  const outcome = await linkedQueryAsync(`
    delete from public.jobs where ${jobKeys.join(" or ") || "false"};
    delete from public.blocks where ${blockPairs ? `(blocker_id, blocked_id) in (${blockPairs})` : "false"};
    delete from public.review_corrections where review_id in (select id from public.reviews where ${reviewScope}) or requested_by in (${ul(users)});
    delete from public.review_versions where review_id in (select id from public.reviews where ${reviewScope});
    delete from public.reviews where ${reviewScope};
    delete from public.moderation_cases where reporter_id in (${ul(users)})${cases.length ? ` or id in (${ul(cases)})` : ""};
    delete from public.analytics_events where actor_id in (${ul(users)});
    delete from public.audit_events where actor_id in (${ul(users)});
  `);
  if (outcome.status !== 0) throw new Error(`Synthetic trust cleanup failed: ${(outcome.stderr || outcome.stdout).slice(0, 400)}`);
}

async function publishedBrief(ownerId, status = "published") {
  const { data, error } = await db.from("briefs").insert({
    owner_id: ownerId, title: "Synthetic narration", description: "Narrate a synthetic documentary.",
    role_ids: ["voice-over-reader"], skill_ids: ["narrator-documentary"], deliverables: "One clean recording.",
    acceptance_criteria: "Clear audio.", deadline: "2099-12-31", city: "Hyderabad", remote: true,
    languages: ["English"], collaboration_mode: "skill_exchange", reciprocal_deliverable: null,
    budget_min: null, budget_max: null, currency: null, payment_channel: null,
    usage_rights: "Synthetic documentary", attribution: "Synthetic credit", revision_limit: 0,
    cancellation_terms: "Cancel before work begins.", visibility: "verified", status,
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

async function workSample(profileId, moderationStatus) {
  const { data, error } = await db.from("portfolio_items").insert({
    profile_id: profileId, kind: "link", external_url: `https://example.invalid/${randomUUID()}`,
    title: "Synthetic work sample", rights_declared_at: new Date().toISOString(),
    moderation_status: moderationStatus,
  }).select("id").single();
  assert.equal(error, null, `Synthetic ${moderationStatus} portfolio insert failed`);
  return data;
}

// Reaches completed through the real Task 10 path: signed agreement -> submission.create
// -> provider confirm -> owner complete. Never a direct requests update.
async function pairFixture({ sender, recipient, complete = true } = {}) {
  sender ??= await user();
  recipient ??= await newProvider();
  const brief = await publishedBrief(sender.id);
  const created = await payload(await call("request.create", sender.token, { briefId: brief.id, recipientUserId: recipient.id }));
  assert.equal(created.request.status, "sent", await JSON.stringify(created).slice(0, 200));
  const accepted = await payload(await call("request.transition", recipient.token,
    { requestId: created.request.id, action: "accept", expectedVersion: created.request.version }));
  if (!complete) return { sender, recipient, brief, request: accepted.request };
  const terms = skillTerms();
  const first = await payload(await call("agreement.sign", sender.token, { requestId: created.request.id, expectedVersion: accepted.request.version, terms }));
  const second = await payload(await call("agreement.sign", recipient.token, { requestId: created.request.id, expectedVersion: first.requestVersion, terms }));
  const submitted = await payload(await call("submission.create", recipient.token, { requestId: created.request.id, notes: "Delivery complete", files: [] }));
  const confirmed = await payload(await call("request.complete", recipient.token, { requestId: created.request.id, expectedVersion: submitted.requestVersion }));
  assert.equal(confirmed.awaitingOwnerConfirmation, true);
  const done = await payload(await call("request.complete", sender.token, { requestId: created.request.id, expectedVersion: confirmed.requestVersion }));
  assert.equal(done.request.status, "completed");
  return { sender, recipient, brief, request: done.request };
}

const reviewInput = (requestId, rating = 5, comment = "Clear and reliable") => ({ requestId, rating, comment });

hostedCase("unauthenticated trust mutations are refused with 401", async () => {
  for (const [action, body] of [
    ["review.create", reviewInput(randomUUID())],
    ["report.create", { subjectType: "profile", subjectId: randomUUID(), reason: "misrepresentation", details: "" }],
    ["block.create", { blockedUserId: randomUUID(), action: "create" }],
  ]) {
    const response = await fetchWithGatewayRetry(`${base}?action=${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 401, `${action} must require authentication`);
    assert.equal((await payload(response)).error.code, "unauthorized");
  }
});

hostedCase("only completed participants may review, once per collaboration, replays are recorded", async () => {
  const track = { users: [], requests: [] };
  try {
    const pending = await pairFixture({ complete: false });
    track.users.push(pending.sender.id, pending.recipient.id);
    track.requests.push(pending.request.id);
    await expectError(await call("review.create", pending.sender.token, reviewInput(pending.request.id)), 409, "collaboration_incomplete");
    const done = await pairFixture();
    track.users.push(done.sender.id, done.recipient.id);
    track.requests.push(done.request.id);
    const outsider = await user();
    track.users.push(outsider.id);
    await expectError(await call("review.create", outsider.token, reviewInput(done.request.id)), 404, "request_not_found");
    const key = randomUUID();
    const created = await call("review.create", done.sender.token, reviewInput(done.request.id), key);
    assert.equal(created.status, 201, await created.clone().text());
    const review = (await payload(created)).review;
    assert.equal(review.authorId, done.sender.id);
    assert.equal(review.subjectUserId, done.recipient.id);
    assert.equal(review.status, "published");
    assert.equal(review.version, 1);
    await expectError(await call("review.create", done.sender.token, reviewInput(done.request.id, 4, "Changed")), 409, "review_exists");
    const replay = await call("review.create", done.sender.token, reviewInput(done.request.id), key);
    assert.equal(replay.status, 201, "Replaying the recorded idempotent response keeps 201");
    assert.equal((await payload(replay)).review.id, review.id);
    const [rows] = linkedQuery(`select count(*)::int as reviews from public.reviews where request_id = '${done.request.id}'`);
    assert.equal(rows.reviews, 1, "Replay created no second review");
    const mine = await payload(await get("review.mine", done.sender.token));
    assert.equal(mine.reviews.length, 1);
    assert.equal(mine.reviews[0].requestId, done.request.id);
    assert.equal(mine.reviews[0].authorId, done.sender.id);
    assert.equal((await db.from("review_versions").select("id").eq("review_id", review.id)).data.length, 1, "Version 1 is recorded on create");
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("the public projection hides private identifiers, hidden reviews, and non-public authors", async () => {
  const track = { users: [], requests: [] };
  try {
    const recipient = await newProvider();
    const publicAuthor = await user();
    const publicProfile = await createPublicProfile(publicAuthor.id, {
      languages: ["English"], collaboration_modes: ["skill_exchange"], headline: "Renowned synthetic editor",
    });
    const hiddenAuthor = await user();
    track.users.push(recipient.id, publicAuthor.id, hiddenAuthor.id);
    const first = await pairFixture({ sender: publicAuthor, recipient });
    const second = await pairFixture({ sender: hiddenAuthor, recipient });
    track.requests.push(first.request.id, second.request.id);
    const visible = await payload(await call("review.create", publicAuthor.token, reviewInput(first.request.id, 5, "Professional and prepared")));
    await call("review.create", hiddenAuthor.token, reviewInput(second.request.id, 4, "Quietly helpful"));
    const viewer = await user();
    track.users.push(viewer.id);
    const listed = await payload(await get(`review.list&user_id=${recipient.id}`, viewer.token));
    assert.deepEqual(Object.keys(listed.reviews[0]).sort(), ["authorName", "authorProfileId", "comment", "createdAt", "id", "rating", "version"]);
    assert.equal(listed.reviews.length, 1, "Reviews from authors without a public profile are not displayed");
    assert.equal(listed.reviews[0].authorProfileId, publicProfile.id);
    assert.equal(listed.reviews[0].authorName, "Renowned synthetic editor");
    assert.equal(listed.reviews[0].rating, 5);
    await db.from("reviews").update({ status: "hidden" }).eq("id", visible.review.id);
    assert.deepEqual((await payload(await get(`review.list&user_id=${recipient.id}`, viewer.token))).reviews, [], "Hidden reviews disappear");
    const privateSubject = await user();
    await createProfile(privateSubject.id, { visibility: "private" });
    track.users.push(privateSubject.id);
    await expectError(await get(`review.list&user_id=${privateSubject.id}`, viewer.token), 404, "profile_not_found");
    await expectError(await get(`review.list&user_id=${randomUUID()}`, viewer.token), 404, "profile_not_found");
    await expectError(await get(`review.list&user_id=not-a-uuid`, viewer.token), 422, "validation_failed");
    await expectError(await get("review.list", viewer.token), 422, "validation_failed");
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("correction requests park a pending proposal without touching the published review", async () => {
  const track = { users: [], requests: [], corrections: [] };
  try {
    const done = await pairFixture();
    track.users.push(done.sender.id, done.recipient.id);
    track.requests.push(done.request.id);
    const review = (await payload(await call("review.create", done.sender.token, reviewInput(done.request.id, 3, "Original feedback")))).review;
    await expectError(await call("review.correctionRequest", done.recipient.token,
      { reviewId: review.id, rating: 4, comment: "Someone else's wish" }), 404, "not_found");
    const first = await call("review.correctionRequest", done.sender.token,
      { reviewId: review.id, rating: 4, comment: "Corrected factual detail" });
    assert.equal(first.status, 201, await first.clone().text());
    const correction = (await payload(first)).correction;
    track.corrections.push(correction.id);
    assert.equal(correction.status, "pending");
    assert.equal(correction.requestedBy, done.sender.id);
    const stored = await db.from("reviews").select("rating,comment,version").eq("id", review.id).single();
    assert.deepEqual(stored.data, { rating: 3, comment: "Original feedback", version: 1 }, "The published review stays untouched");
    await expectError(await call("review.correctionRequest", done.sender.token,
      { reviewId: review.id, rating: 5, comment: "A second pending proposal" }), 409, "correction_pending");
    await db.from("reviews").update({ status: "hidden" }).eq("id", review.id);
    await expectError(await call("review.correctionRequest", done.sender.token,
      { reviewId: review.id, rating: 5, comment: "After hiding" }), 409, "invalid_transition");
    await expectError(await call("review.correctionRequest", done.sender.token,
      { reviewId: randomUUID(), rating: 5, comment: "No such review" }), 404, "not_found");
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("only moderators decide corrections and approval appends a matching version", async () => {
  const track = { users: [], requests: [], corrections: [] };
  try {
    const done = await pairFixture();
    const moderator = await user({ role: "moderator" });
    track.users.push(done.sender.id, done.recipient.id, moderator.id);
    track.requests.push(done.request.id);
    const review = (await payload(await call("review.create", done.sender.token, reviewInput(done.request.id, 2, "Missed the brief")))).review;
    const correction = (await payload(await call("review.correctionRequest", done.sender.token,
      { reviewId: review.id, rating: 4, comment: "Corrected the factual detail" }))).correction;
    track.corrections.push(correction.id);
    const denied = await directRpc("marketplace_review_correction_decide", done.recipient.id,
      { correctionId: correction.id, decision: "approved", reason: "Evidence accepted" });
    assert.match(denied.error.message, /^forbidden:/, "Non-moderators cannot decide corrections");
    const unvalidated = await directRpc("marketplace_review_correction_decide", moderator.id,
      { correctionId: correction.id, decision: "maybe", reason: null });
    assert.match(unvalidated.error.message, /^invalid_submission:/, "A hostile decision string must not reach the enum cast as 22P02");
    const ghost = await directRpc("marketplace_review_correction_decide", moderator.id,
      { correctionId: randomUUID(), decision: "approved", reason: null });
    assert.match(ghost.error.message, /^not_found:/);
    const approved = await directRpc("marketplace_review_correction_decide", moderator.id,
      { correctionId: correction.id, decision: "approved", reason: "Evidence accepted" });
    assert.equal(approved.error, null);
    assert.equal(approved.data.status, 200);
    assert.equal(approved.data.body.correction.status, "approved");
    assert.equal(approved.data.body.review.version, 2);
    assert.equal(approved.data.body.review.rating, 4);
    assert.equal(approved.data.body.review.comment, "Corrected the factual detail");
    const versions = await db.from("review_versions").select("version,rating,comment").eq("review_id", review.id).order("version");
    assert.deepEqual(versions.data, [
      { version: 1, rating: 2, comment: "Missed the brief" },
      { version: 2, rating: 4, comment: "Corrected the factual detail" },
    ]);
    const twice = await directRpc("marketplace_review_correction_decide", moderator.id,
      { correctionId: correction.id, decision: "rejected", reason: "Late retry" });
    assert.match(twice.error.message, /^not_found:/, "Only pending corrections can be decided");
    const [jobs] = linkedQuery(`select count(*)::int as jobs from public.jobs where dedupe_key = 'review_correction_decided:${correction.id}'`);
    assert.equal(jobs.jobs, 1, "The requester gets exactly one queued notification job");
    const secondCorrection = (await payload(await call("review.correctionRequest", done.sender.token,
      { reviewId: review.id, rating: 1, comment: "Retracted" }))).correction;
    track.corrections.push(secondCorrection.id);
    const rejected = await directRpc("marketplace_review_correction_decide", moderator.id,
      { correctionId: secondCorrection.id, decision: "rejected", reason: "No evidence" });
    assert.equal(rejected.data.body.correction.status, "rejected");
    assert.equal(rejected.data.body.review.version, 2, "Rejection leaves the review unchanged");
    const [rows] = linkedQuery(`select count(*)::int as versions from public.review_versions where review_id = '${review.id}'`);
    assert.equal(rows.versions, 2, "Rejection appends no version row");
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("reports validate the fixed reasons, subject visibility, duplicates, and moderator fan-out", async () => {
  const track = { users: [], requests: [], cases: [] };
  try {
    const reporter = await user();
    const publicOwner = await newProvider();
    const privateOwner = await user();
    const privateProfile = await createProfile(privateOwner.id, { visibility: "private" });
    const done = await pairFixture({ sender: reporter, recipient: publicOwner });
    track.users.push(reporter.id, publicOwner.id, privateOwner.id, done.sender.id, done.recipient.id);
    track.requests.push(done.request.id);
    await expectError(await call("report.create", reporter.token,
      { subjectType: "profile", subjectId: publicOwner.id, reason: "Private custom text", details: "" }), 422, "validation_failed");
    await expectError(await call("report.create", reporter.token,
      { subjectType: "profile", subjectId: privateProfile.id, reason: "other", details: "Hidden account" }), 404, "not_found");
    const [moderators] = linkedQuery(`select count(*)::int as moderators from public.marketplace_users
      where role in ('moderator','admin') and suspended_at is null
      and deletion_requested_at is null and deletion_completed_at is null`);
    const created = await call("report.create", reporter.token,
      { subjectType: "profile", subjectId: publicOwner.profile.id, reason: "misrepresentation", details: "The listed skill is inaccurate." });
    assert.equal(created.status, 201, await created.clone().text());
    const report = (await payload(created)).report;
    track.cases.push(report.id);
    assert.equal(report.status, "open");
    assert.equal(report.subjectType, "profile");
    await expectError(await call("report.create", reporter.token,
      { subjectType: "profile", subjectId: publicOwner.profile.id, reason: "harassment", details: "Again" }), 409, "report_exists");
    const stranger = await user();
    track.users.push(stranger.id);
    await expectError(await call("report.create", stranger.token,
      { subjectType: "request", subjectId: done.request.id, reason: "other", details: "" }), 404, "not_found");
    const requestReport = await call("report.create", reporter.token,
      { subjectType: "request", subjectId: done.request.id, reason: "payment_scam", details: "Off-platform demands" });
    assert.equal(requestReport.status, 201);
    track.cases.push((await payload(requestReport)).report.id);
    for (const caseId of track.cases) {
      const [jobs] = linkedQuery(`select count(*)::int as jobs from public.jobs where dedupe_key like 'report_received:${caseId}:%'`);
      assert.equal(jobs.jobs, moderators.moderators, "One notification job per active moderator");
    }
    const [audit] = linkedQuery(`select count(*)::int as events from public.audit_events where action = 'report.create' and subject_id = any(array[${track.cases.map((id) => `'${id}'`).join(",")}])`);
    assert.ok(audit.events >= 2, "Accepted reports are audited");
    const [analytics] = linkedQuery(`select count(*)::int as events from public.analytics_events where actor_id = '${reporter.id}' and name = 'report_created'`);
    assert.equal(analytics.events, 2);
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("the public review wall follows the same discovery predicate as a profile page", async () => {
  const track = { users: [], requests: [], blocks: [] };
  try {
    const subject = await newProvider();
    const listed = await user();
    const listedProfile = await createPublicProfile(listed.id, {
      headline: "Listed synthetic editor", languages: ["English"], collaboration_modes: ["skill_exchange"],
    });
    const distant = await user();
    await createPublicProfile(distant.id, {
      headline: "Distant synthetic editor", languages: ["English"], collaboration_modes: ["skill_exchange"],
    });
    const viewer = await user();
    const bystander = await user();
    track.users.push(subject.id, listed.id, distant.id, viewer.id, bystander.id);
    const first = await pairFixture({ sender: listed, recipient: subject });
    const second = await pairFixture({ sender: distant, recipient: subject });
    track.requests.push(first.request.id, second.request.id);
    assert.equal((await call("review.create", listed.token, reviewInput(first.request.id, 5, "Dependable"))).status, 201);
    assert.equal((await call("review.create", distant.token, reviewInput(second.request.id, 4, "Also reliable"))).status, 201);
    assert.equal((await payload(await get(`review.list&user_id=${subject.id}`, viewer.token))).reviews.length, 2,
      "Two public authors are listed before any block exists");
    await call("block.create", distant.token, { blockedUserId: viewer.id, action: "create" });
    track.blocks.push([distant.id, viewer.id]);
    const filtered = await payload(await get(`review.list&user_id=${subject.id}`, viewer.token));
    assert.deepEqual(filtered.reviews.map((row) => row.authorProfileId), [listedProfile.id],
      "An author who blocked the viewer does not appear in that viewer's listing");
    assert.equal((await payload(await get(`review.list&user_id=${subject.id}`, bystander.token))).reviews.length, 2,
      "The same review stays visible to someone the author did not block");
    await call("block.create", subject.token, { blockedUserId: viewer.id, action: "create" });
    track.blocks.push([subject.id, viewer.id]);
    await expectError(await get(`review.list&user_id=${subject.id}`, viewer.token), 404, "profile_not_found",
      "awaiting: the wall owner's block must hide the wall, as profile.get does");
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("portfolio and brief reports require the subject's own discovery rule to pass", async () => {
  const track = { users: [], cases: [], blocks: [] };
  try {
    const owner = await newProvider();
    const reporter = await user();
    track.users.push(owner.id, reporter.id);
    const approved = await workSample(owner.profile.id, "approved");
    await workSample(owner.profile.id, "pending");
    const live = await publishedBrief(owner.id);
    const draft = await publishedBrief(owner.id, "draft");
    const itemReport = await call("report.create", reporter.token,
      { subjectType: "portfolio_item", subjectId: approved.id, reason: "misrepresentation", details: "The sample is not theirs." });
    assert.equal(itemReport.status, 201, await itemReport.clone().text());
    track.cases.push((await payload(itemReport)).report.id);
    const pending = await db.from("portfolio_items").select("id").eq("profile_id", owner.profile.id)
      .eq("moderation_status", "pending").single();
    await expectError(await call("report.create", reporter.token,
      { subjectType: "portfolio_item", subjectId: pending.data.id, reason: "other", details: "" }), 404, "not_found");
    const briefReport = await call("report.create", reporter.token,
      { subjectType: "brief", subjectId: live.id, reason: "payment_scam", details: "Demands payment off platform." });
    assert.equal(briefReport.status, 201, await briefReport.clone().text());
    track.cases.push((await payload(briefReport)).report.id);
    await expectError(await call("report.create", reporter.token,
      { subjectType: "brief", subjectId: draft.id, reason: "other", details: "" }), 404, "not_found");
    const unverifiedOwner = await user({ approved: false });
    track.users.push(unverifiedOwner.id);
    const unverifiedBrief = await publishedBrief(unverifiedOwner.id);
    await expectError(await call("report.create", reporter.token,
      { subjectType: "brief", subjectId: unverifiedBrief.id, reason: "other", details: "" }), 404, "not_found",
      "awaiting: a brief whose owner is not verified is undiscoverable, so it is unreportable");
    await call("block.create", reporter.token, { blockedUserId: owner.id, action: "create" });
    track.blocks.push([reporter.id, owner.id]);
    const blockedSample = await workSample(owner.profile.id, "approved");
    await expectError(await call("report.create", reporter.token,
      { subjectType: "portfolio_item", subjectId: blockedSample.id, reason: "other", details: "" }), 404, "not_found",
      "awaiting: discovery blocks must apply to report targets too");
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("message and review reports stay inside participants and the public projection", async () => {
  const track = { users: [], requests: [], cases: [] };
  try {
    const subject = await newProvider();
    const plainAuthor = await user();
    const publicAuthor = await user();
    await createPublicProfile(publicAuthor.id, { languages: ["English"], collaboration_modes: ["skill_exchange"] });
    const bystander = await user();
    const stranger = await user();
    track.users.push(subject.id, plainAuthor.id, publicAuthor.id, bystander.id, stranger.id);
    const open = await pairFixture({ sender: plainAuthor, recipient: subject, complete: false });
    track.requests.push(open.request.id);
    const sent = await payload(await call("message.send", plainAuthor.token,
      { requestId: open.request.id, clientMessageId: randomUUID(), body: "A reportable synthetic message." }));
    const outsiderReport = await call("report.create", stranger.token,
      { subjectType: "message", subjectId: sent.message.id, reason: "harassment", details: "Not my conversation." });
    assert.equal(outsiderReport.status, 404, await outsiderReport.clone().text());
    const participantReport = await call("report.create", plainAuthor.token,
      { subjectType: "message", subjectId: sent.message.id, reason: "harassment", details: "Abusive message." });
    assert.equal(participantReport.status, 201, await participantReport.clone().text());
    track.cases.push((await payload(participantReport)).report.id);
    const displayed = await pairFixture({ sender: publicAuthor, recipient: subject });
    const undisplayed = await pairFixture({ sender: plainAuthor, recipient: subject });
    track.requests.push(displayed.request.id, undisplayed.request.id);
    const shown = (await payload(await call("review.create", publicAuthor.token, reviewInput(displayed.request.id, 5, "Great to work with")))).review;
    const hiddenAuthorReview = (await payload(await call("review.create", plainAuthor.token, reviewInput(undisplayed.request.id, 4, "Quietly helpful")))).review;
    const shownReport = await call("report.create", bystander.token,
      { subjectType: "review", subjectId: shown.id, reason: "other", details: "A displayed review." });
    assert.equal(shownReport.status, 201, await shownReport.clone().text());
    track.cases.push((await payload(shownReport)).report.id);
    const subjectReport = await call("report.create", subject.token,
      { subjectType: "review", subjectId: hiddenAuthorReview.id, reason: "misrepresentation", details: "This is inaccurate." });
    assert.equal(subjectReport.status, 201, "The reviewed member can always report the review about them");
    track.cases.push((await payload(subjectReport)).report.id);
    await expectError(await call("report.create", bystander.token,
      { subjectType: "review", subjectId: hiddenAuthorReview.id, reason: "other", details: "" }), 404, "not_found",
      "awaiting: a review the projection hides must not be reportable as public content");
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("every trust function verifies the actor inside SQL", async () => {
  const track = { users: [] };
  try {
    const pending = await user({ approved: false });
    track.users.push(pending.id);
    for (const [rpc, body] of [
      ["marketplace_review_create", { requestId: randomUUID(), rating: 5, comment: "Unverified attempt" }],
      ["marketplace_report_create", { subjectType: "profile", subjectId: randomUUID(), reason: "other", details: "" }],
      ["marketplace_block_write", { blockedUserId: randomUUID(), action: "create" }],
      ["marketplace_review_correction_request", { reviewId: randomUUID(), rating: 4, comment: "Unverified attempt" }],
      ["marketplace_review_correction_decide", { correctionId: randomUUID(), decision: "approved", reason: null }],
    ]) {
      const result = await directRpc(rpc, pending.id, body);
      assert.match(result.error.message, /^verification_required:/, `${rpc} must re-verify the actor in SQL`);
    }
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("blocks are idempotent, refuse self and ghost targets, and gate messaging both ways", async () => {
  const track = { users: [], requests: [] };
  try {
    const sender = await user();
    const recipient = await newProvider();
    track.users.push(sender.id, recipient.id);
    await expectError(await call("block.create", sender.token, { blockedUserId: sender.id, action: "create" }), 422, "invalid_submission");
    await expectError(await call("block.create", sender.token, { blockedUserId: randomUUID(), action: "create" }), 404, "not_found");
    const open = await pairFixture({ sender, recipient, complete: false });
    track.requests.push(open.request.id);
    const message = (body) => ({ requestId: open.request.id, clientMessageId: randomUUID(), body });
    const before = await call("message.send", sender.token, message("Before blocking"));
    assert.equal(before.status, 201, await before.clone().text());
    const key = randomUUID();
    const blocked = await call("block.create", sender.token, { blockedUserId: recipient.id, action: "create" }, key);
    assert.equal(blocked.status, 201, await blocked.clone().text());
    const replay = await call("block.create", sender.token, { blockedUserId: recipient.id, action: "create" }, key);
    assert.equal(replay.status, 201, "Replaying the recorded block response keeps 201");
    const again = await call("block.create", sender.token, { blockedUserId: recipient.id, action: "create" });
    assert.equal(again.status, 201, "Blocking twice is idempotent");
    const [state] = linkedQuery(`
      select (select count(*)::int from public.blocks where blocker_id = '${sender.id}' and blocked_id = '${recipient.id}') as rows,
        (select count(*)::int from public.analytics_events where actor_id = '${sender.id}' and name = 'block_created') as metrics`);
    assert.equal(state.rows, 1, "A distinct key on an existing block creates no second row");
    assert.equal(state.metrics, 1, "Exactly one block_created metric for the one row that was created");
    await expectError(await call("message.send", sender.token, message("After blocking")), 403, "blocked");
    const removed = await call("block.remove", sender.token, { blockedUserId: recipient.id, action: "remove" });
    assert.equal(removed.status, 200);
    const removedAgain = await call("block.remove", sender.token, { blockedUserId: recipient.id, action: "remove" });
    assert.equal(removedAgain.status, 200, "Removing twice is idempotent");
    const after = await call("message.send", sender.token, message("After unblocking"));
    assert.equal(after.status, 201, "block.remove restores message.send against 0007_collaboration.sql:464");
    await expectError(await call("block.remove", sender.token, { blockedUserId: randomUUID(), action: "remove" }), 404, "not_found");
  } finally {
    await purgeTrust(track);
  }
});

// Round-2 review finding I-B: both writes took their second membership lock only as the implicit
// FOR KEY SHARE of an FK insert, i.e. after the actor row and the request row were already held,
// inverting the users-first order every other path uses (0007_collaboration.sql:263-270 sorted the
// pair for exactly this reason). A Postgres deadlock has no code prefix, so mapDatabaseError turns it
// into 500 database_error (mutations.ts:52-59) on a legitimate action. These two cases are smoke
// tests of the 2xx contract under reciprocal timing, not proof of the ordering: against the unrepaired
// schema the review case passed in r26, r27 and r28 (including a 10-round variant), so the race window
// is narrower than an HTTP round trip and a future re-inversion could well stay green. The
// deterministic evidence for the invariant is the barrier probes r29 (unsorted order -> 40P01) and
// r40 (sorted order -> both succeed) plus the hosted prosrc pin in r38 and the catalog case below.
hostedCase("reciprocal concurrent blocks lock both memberships without deadlocking", async () => {
  const track = { users: [], blocks: [] };
  try {
    for (const round of [0, 1, 2]) {
      const ann = await user();
      const bob = await user();
      track.users.push(ann.id, bob.id);
      const responses = await Promise.all([
        call("block.create", ann.token, { blockedUserId: bob.id, action: "create" }),
        call("block.create", bob.token, { blockedUserId: ann.id, action: "create" }),
      ]);
      for (const response of responses) {
        assert.equal(response.status, 201, `Reciprocal block round ${round} failed: ${await response.clone().text()}`);
      }
      track.blocks.push([ann.id, bob.id], [bob.id, ann.id]);
    }
  } finally {
    await purgeTrust(track);
  }
});

hostedCase("both parties reviewing one completed collaboration concurrently stay 201", async () => {
  const track = { users: [], requests: [] };
  try {
    for (const round of [0, 1, 2]) {
      const done = await pairFixture();
      track.users.push(done.sender.id, done.recipient.id);
      track.requests.push(done.request.id);
      const responses = await Promise.all([
        call("review.create", done.sender.token, reviewInput(done.request.id, 5, "Dependable")),
        call("review.create", done.recipient.token, reviewInput(done.request.id, 4, "Professional")),
      ]);
      for (const response of responses) {
        assert.equal(response.status, 201, `Two-sided review round ${round} failed: ${await response.clone().text()}`);
      }
    }
  } finally {
    await purgeTrust(track);
  }
});

// Round-3 review finding I-3, answered as a deterministic guard rather than more timing: the ordering
// the two cases above depend on is asserted here against the hosted catalog, so re-inverting the pair
// or moving the gate behind a lock fails on a fixed string comparison instead of on a race that r26,
// r27 and r28 showed it can win anyway. Round-5 review finding M-8 widened the gate assertion: matching
// only the sorted-pair text let a body lock some *other* row ahead of the gate and still pass, which is
// the same defect round 4 fixed. Statements are read with `--` comments stripped, because the shipped
// key-share rationale is a comment that names FOR KEY SHARE. The guard pins literal text, so it is a
// change-detector, not a proof: renaming v_lock_first or re-wrapping a statement fails it for the wrong
// reason, and a reordering that keeps these words in place can still pass it.
hostedCase("the hosted pair-lock bodies keep the sorted pair and authorize before locking", async () => {
  const rows = linkedQuery(`
    select p.proname, p.prosrc
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('marketplace_review_create', 'marketplace_block_write')
  `);
  assert.equal(rows.length, 2, "Both pair-locking trust writes must exist in the hosted catalog");
  for (const { proname, prosrc } of rows) {
    const body = prosrc.split("\n").map((line) => line.replace(/--.*$/, "")).join("\n");
    const gate = body.indexOf("'verification_required:");
    const first = body.indexOf("where id = v_lock_first for update;");
    const second = body.indexOf("where id = v_lock_second for update;");
    const anyLock = body.search(/for\s+(update|no key update|share|key share)/i);
    assert.ok(body.includes("select least(") && body.includes("greatest("),
      `${proname} must sort the membership pair before locking it`);
    assert.ok(!body.includes("in (v_lock_first, v_lock_second)"),
      `${proname} must not lock the pair through one IN list, whose order the planner picks`);
    assert.ok(first > 0 && second > first,
      `${proname} must take the sorted pair as two single-row locks in that order`);
    assert.ok(gate >= 0 && gate < first,
      `${proname} must clear the actor gate before the sorted pair is locked`);
    assert.ok(gate >= 0 && (anyLock === -1 || gate < anyLock),
      `${proname} must clear the actor gate before the first locking statement of any kind, so a ` +
      `payload-supplied id cannot make an unrelated row wait behind an unauthorized caller`);
  }
});

// Round-2 review finding I-A, pinned as a contract rather than left incidental: the wall applies the
// discovery predicate to the subject with no owner carve-out, so profile.upsert (which resets
// visibility to private at 0004_profiles_verification.sql:208) takes a member's own wall away from
// them until they re-publish. This is the brief's own rule, not an omission: its reference wall
// throws 404 profile_not_found for any profile whose visibility is not public with no actor branch
// (task-11-brief.md:580), so the owner is treated as just another viewer of discoverability. RLS
// still lets a member read their own talent_profiles row (0001_marketplace_core.sql:345-346) and
// profiles.ts:67 keeps that, so only the wall is affected. Subject-facing self access to review
// versions and corrections is Task 11A's privacy export (plan:7514); this case exists so that
// hand-off is measured against a stated current behaviour instead of a silent one.
hostedCase("the wall owner reads their own reviews only while the profile is publicly discoverable", async () => {
  const track = { users: [], requests: [] };
  try {
    const subject = await newProvider();
    const author = await user();
    await createPublicProfile(author.id, { headline: "Listed synthetic author", languages: ["English"], collaboration_modes: ["skill_exchange"] });
    track.users.push(subject.id, author.id);
    const done = await pairFixture({ sender: author, recipient: subject });
    track.requests.push(done.request.id);
    assert.equal((await call("review.create", author.token, reviewInput(done.request.id, 5, "Dependable"))).status, 201);
    const whilePublic = await get(`review.list&user_id=${subject.id}`, subject.token);
    assert.equal(whilePublic.status, 200, "A public member sees their own wall");
    const listed = (await payload(whilePublic)).reviews;
    assert.equal(listed.length, 1);
    assert.equal("authorId" in listed[0], false, "The self view stays inside the same minimal projection");
    const { error: privateError } = await db.from("talent_profiles").update({ visibility: "private" }).eq("user_id", subject.id);
    assert.equal(privateError, null);
    await expectError(await get(`review.list&user_id=${subject.id}`, subject.token), 404, "profile_not_found",
      "awaiting: with the profile out of public discovery the wall hides even from its own subject");
    const { error: republishError } = await db.from("talent_profiles").update({ visibility: "public" }).eq("user_id", subject.id);
    assert.equal(republishError, null);
    const afterRepublish = await payload(await get(`review.list&user_id=${subject.id}`, subject.token));
    assert.equal(afterRepublish.reviews.length, 1, "Restoring discoverability restores the wall, so the 404 is the visibility rule");
  } finally {
    await purgeTrust(track);
  }
});

test("trust input schemas refuse malformed bodies before SQL", () => {
  assert.equal(reviewCreateInputSchema.safeParse({ requestId: randomUUID(), rating: 5, comment: "Fine" }).success, true);
  assert.equal(reviewCreateInputSchema.safeParse({ requestId: randomUUID(), rating: 6, comment: "Too high" }).success, false);
  assert.equal(reviewCreateInputSchema.safeParse({ requestId: "not-a-uuid", rating: 4, comment: "Bad id" }).success, false);
  assert.equal(reviewCreateInputSchema.safeParse({ requestId: randomUUID(), rating: 4, comment: "Bad id", extra: 1 }).success, false);
  assert.equal(reviewCorrectionInputSchema.safeParse({ reviewId: randomUUID(), rating: 1, comment: "Corrected" }).success, true);
  assert.equal(reportCreateInputSchema.safeParse({ subjectType: "brief", subjectId: randomUUID(), reason: "other", details: "" }).success, true);
  assert.equal(reportCreateInputSchema.safeParse({ subjectType: "profile", subjectId: randomUUID(), reason: "anything else", details: "" }).success, false);
  assert.equal(reportCreateInputSchema.safeParse({ subjectType: "unknown_type", subjectId: randomUUID(), reason: "other", details: "" }).success, false);
  assert.equal(blockWriteInputSchema.safeParse({ blockedUserId: randomUUID(), action: "create" }).success, true);
  assert.equal(blockWriteInputSchema.safeParse({ blockedUserId: randomUUID(), action: "mute" }).success, false);
});

finalResidueSweep();
