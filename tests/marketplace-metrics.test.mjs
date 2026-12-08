import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  call, createPublicProfile, db, expectError, finalResidueSweep, get, hostedCase, linkedQuery,
  linkedQueryAsync, onePixelPng, payload, seedProfileLinks, trackStorageObject, user,
} from "./marketplace-test-helpers.mjs";

// Task 13: every first-party metric event must be emitted exactly once, by the transaction that
// changes the row, with only the properties the plan's table allows. Cases 1-6 and 13-14 measure the
// emission contract; cases 7-12 measure the pilot queries against fixture data whose timestamps and
// current-version rows are set directly, because the queries must read current private rows rather
// than count events.

const futureDeadline = () => new Date(Date.now() + 30 * 86_400_000).toISOString();
const ul = (ids) => ids.length ? ids.map((id) => `'${id}'::uuid`).join(",") : "null::uuid";

const paidTerms = (overrides = {}) => ({
  deliverables: ["One edited 60-second reel"],
  deadlines: [futureDeadline()],
  revisionLimit: 1,
  usageRights: "Paid social use for 12 months",
  attribution: "Editor credit",
  cancellationTerms: "Mutual cancellation before work begins",
  paid: {
    amount: 10000, currency: "INR", milestones: ["Rough cut", "Final reel"],
    paymentChannel: "Bank transfer outside Takeok", settlementIsExternal: true,
  },
  ...overrides,
});

const validBrief = (overrides = {}) => ({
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
  ...overrides,
});

const signInput = (requestId, expectedVersion, terms) => ({ requestId, expectedVersion, terms });
const submissionCreateInput = (requestId, notes, files) => ({ requestId, notes, files });
const submissionReplaceInput = (requestId, submissionId, expectedVersion, notes, files) =>
  ({ requestId, submissionId, expectedVersion, notes, files });
const completeInput = (requestId, expectedVersion) => ({ requestId, expectedVersion });

// The event rows this suite cares about, with their key set already ordered for deep comparison.
function events(where) {
  return linkedQuery(`
    select id, name, actor_id::text as actor_id, properties::text as properties, created_at,
      (select array_agg(k order by k) from jsonb_object_keys(properties) k) as keys
    from public.analytics_events where ${where} order by id;
  `);
}
const props = (row) => JSON.parse(row.properties);
const eventNames = (where) => events(where).map((row) => row.name);

function countEvents(where) {
  const [row] = linkedQuery(`select count(*)::int as total from public.analytics_events where ${where};`);
  return row.total;
}

// Shifts an event's timestamp so a measure can be exercised at a known age. Returns nothing: the
// update is the assertion's setup, and the case re-reads the row it changed.
function ageEvent(eventId, ms) {
  const outcome = linkedQuery(`
    update public.analytics_events set created_at = now() - make_interval(secs => ${ms / 1000})
      where id = ${eventId} returning id;
  `);
  assert.equal(outcome.length, 1, "Aged event row must exist");
}

// Two rows whose DIFFERENCE is the measurement must be written against one instant. ageEvent resolves now()
// inside each UPDATE, and a hosted statement costs seconds, so ageing a pair with two ageEvent calls leaves
// the round-trip gap inside the interval it was meant to set. An explicit anchor makes the span exact.
function anchorEvent(anchorMs, eventId, msBeforeAnchor) {
  const outcome = linkedQuery(`
    update public.analytics_events
      set created_at = to_timestamp(${anchorMs / 1000}) - make_interval(secs => ${msBeforeAnchor / 1000})
      where id = ${eventId} returning id;
  `);
  assert.equal(outcome.length, 1, "Anchored event row must exist");
}

async function providerProfile(userId, overrides = {}) {
  const profile = await createPublicProfile(userId, {
    languages: ["English", "Hindi"], collaboration_modes: ["skill_exchange", "barter", "paid"], ...overrides,
  });
  await seedProfileLinks(profile.id, { roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"] });
  return profile;
}

async function publishBrief(actor, overrides = {}, key) {
  const response = await call("brief.create", actor.token, validBrief(overrides), key);
  assert.equal(response.status, 201, await response.clone().text());
  return (await payload(response)).brief;
}

// Sent but unanswered request: the emit point for request_sent.
async function sentRequest(owner, provider, briefOverrides = {}) {
  const brief = await publishBrief(owner, briefOverrides);
  const created = await call("request.create", owner.token, { briefId: brief.id, recipientUserId: provider.id });
  assert.equal(created.status, 201, await created.clone().text());
  const request = (await payload(created)).request;
  return { brief, request };
}

// Request the provider has accepted, which is where request_responded is emitted.
async function acceptedRequest(owner, provider) {
  const { brief, request } = await sentRequest(owner, provider);
  const accepted = await call("request.transition", provider.token,
    { requestId: request.id, action: "accept", expectedVersion: request.version });
  assert.equal(accepted.status, 200, await accepted.clone().text());
  return { brief, request: (await payload(accepted)).request };
}

async function signedCollaboration(owner, provider, terms = paidTerms()) {
  const { brief, request } = await acceptedRequest(owner, provider);
  const first = await payload(await call("agreement.sign", owner.token, signInput(request.id, request.version, terms)));
  const second = await payload(await call("agreement.sign", provider.token, signInput(request.id, first.requestVersion, terms)));
  const current = await (await get(`request.get&request_id=${request.id}`, owner.token)).json();
  assert.equal(current.request.status, "active");
  return { brief, terms, request: current.request };
}

async function uploadDeliverable(provider, requestId, filename = "scene.png") {
  const response = await call("media.signUpload", provider.token, {
    bucket: "deliverables-private", requestId, filename, mimeType: "image/png", sizeBytes: onePixelPng.length,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const ticket = await payload(response);
  trackStorageObject("deliverables-private", ticket.path);
  const stored = await fetch(ticket.signedUrl, {
    method: "PUT", headers: { "Content-Type": "image/png", "x-upsert": "false" }, body: onePixelPng,
  });
  assert.equal(stored.ok, true, "Synthetic deliverable PUT failed");
  return { storagePath: ticket.path, filename, mimeType: "image/png", sizeBytes: onePixelPng.length };
}

// Two-sided completion, returning the latest request row.
async function completeCollaboration(owner, provider, request, terms = paidTerms()) {
  const file = await uploadDeliverable(provider, request.id);
  const created = await payload(await call("submission.create", provider.token,
    submissionCreateInput(request.id, "Delivery", [file])));
  const confirmed = await payload(await call("request.complete", provider.token,
    completeInput(request.id, created.requestVersion)));
  assert.equal(confirmed.awaitingOwnerConfirmation, true);
  const done = await payload(await call("request.complete", owner.token,
    completeInput(request.id, confirmed.requestVersion)));
  assert.equal(done.request.status, "completed");
  return done.request;
}

// Task 13 owns these tables for its own actors; the shared cleanup only reaches Task 8-10 rows plus,
// after this task's helper change, the actor-keyed analytics.
async function purgeMetrics({ users = [], cases = [], reviews = [] }) {
  const outcome = await linkedQueryAsync(`
    delete from public.review_versions where review_id in (${reviews.length ? ul(reviews) : "null::uuid"});
    delete from public.reviews where author_id in (${ul(users)}) or subject_user_id in (${ul(users)});
    delete from public.moderation_cases where id in (${cases.length ? ul(cases) : "null::uuid"})
      or reporter_id in (${ul(users)}) or reviewed_by in (${ul(users)});
    delete from public.analytics_events where actor_id in (${ul(users)});
    delete from public.audit_events where actor_id in (${ul(users)});
  `);
  if (outcome.status !== 0) throw new Error(`Synthetic metrics cleanup failed: ${(outcome.stderr || outcome.stdout).slice(0, 400)}`);
}

async function verificationCase(userId) {
  const { data, error } = await db.from("verification_cases").insert({ user_id: userId }).select("*").single();
  assert.equal(error, null, "Synthetic verification case insert failed");
  return data;
}

// ---------------------------------------------------------------------------
// Emission contract
// ---------------------------------------------------------------------------

hostedCase("brief publication emits collaboration mode and an intact role array once", async () => {
  const owner = await user();
  const track = { users: [owner.id] };
  try {
    // Two distinct active roles so the emitted array is checked for element order as well as type.
    // Exactly two, asserted: the seed has nine active roles, so a shorter list would mean the query
    // silently degraded and the order check below stopped existing.
    const roles = linkedQuery(`select id from public.roles where active order by id limit 2;`).map((row) => row.id);
    assert.equal(roles.length, 2, "The hosted taxonomy must expose at least two active roles for the order check");
    const skills = linkedQuery(`select id from public.skills where active and role_id = '${roles[0]}' order by id limit 1;`);
    const brief = await publishBrief(owner, { roleIds: roles, skillIds: skills.map((row) => row.id) });
    assert.deepEqual(brief.roleIds, roles, "The stored role array must match the submitted order");

    const rows = events(`name = 'brief_published' and actor_id = '${owner.id}'`);
    assert.equal(rows.length, 1, "One brief publish emits exactly one event, no matter how many retries follow the response");
    const [event] = rows;
    assert.deepEqual(event.keys, ["collaborationMode", "roleIds"], "brief_published carries the mode and the roles only");
    assert.equal(props(event).collaborationMode, "paid");
    // Compare jsonb to jsonb. briefs.role_ids is text[] (0001_marketplace_core.sql:73), so its ::text
    // rendering is {a,b} and could never equal the emitted ["a","b"]; to_jsonb gives the same JSON array
    // the RPC wrote, which makes the comparison a real order-and-content check rather than a constant false.
    const [shape] = linkedQuery(`
      select jsonb_typeof(properties->'roleIds') as kind,
        jsonb_array_length(properties->'roleIds') as length,
        (properties->'roleIds') = (select to_jsonb(role_ids) from public.briefs where id = '${brief.id}') as matches_stored
      from public.analytics_events where id = ${event.id};
    `);
    assert.equal(shape.kind, "array", "roleIds must be a JSON array, not a stringified Postgres array");
    assert.equal(shape.length, roles.length, "The array must keep every role");
    assert.equal(shape.matches_stored, true, "The emitted roleIds must equal the stored array in the same order");
    assert.equal(props(event).roleIds.length, roles.length);
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("request response emits accept and decline decisions without duplicate retries", async () => {
  const owner = await user();
  const first = await user();
  const second = await user();
  const third = await user();
  const track = { users: [owner.id, first.id, second.id, third.id] };
  try {
    await providerProfile(first.id);
    await providerProfile(second.id);
    await providerProfile(third.id);
    const accepted = await acceptedRequest(owner, first);
    const declined = await sentRequest(owner, second);
    const decline = await call("request.transition", second.token,
      { requestId: declined.request.id, action: "decline", expectedVersion: declined.request.version });
    assert.equal(decline.status, 200, await decline.clone().text());

    assert.deepEqual(eventNames(`name = 'request_responded' and actor_id = '${first.id}'`), ["request_responded"]);
    const [acceptEvent] = events(`name = 'request_responded' and actor_id = '${first.id}'`);
    assert.deepEqual(acceptEvent.keys, ["decision", "requestId"]);
    assert.equal(props(acceptEvent).decision, "accept");
    assert.equal(props(acceptEvent).requestId, accepted.request.id);
    const [declineEvent] = events(`name = 'request_responded' and actor_id = '${second.id}'`);
    assert.equal(props(declineEvent).decision, "decline", "A decline is a response and must be counted as one");
    assert.equal(countEvents(`name = 'request_responded' and actor_id in (${ul([first.id, second.id])})`), 2);

    // The same key replayed with the same payload returns the cached result without re-running the body.
    const key = randomUUID();
    const withdrawn = await sentRequest(owner, third);
    const withdraw = await call("request.transition", owner.token,
      { requestId: withdrawn.request.id, action: "withdraw", expectedVersion: withdrawn.request.version }, key);
    assert.equal(withdraw.status, 200, await withdraw.clone().text());
    assert.equal(countEvents(`name = 'request_responded' and (properties->>'requestId') = '${withdrawn.request.id}'`), 0,
      "Withdrawing is not answering the request and must not be counted as a response");
    const replay = await call("request.transition", owner.token,
      { requestId: withdrawn.request.id, action: "withdraw", expectedVersion: withdrawn.request.version }, key);
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.equal(countEvents(`name = 'request_responded' and (properties->>'requestId') = '${withdrawn.request.id}'`), 0,
      "A replay cannot invent a response event");
    assert.equal(countEvents(`name = 'request_sent' and actor_id = '${owner.id}'`), 3, "Each send emits once");
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("agreement activation emits one signature event per party and per version", async () => {
  const owner = await user();
  const provider = await user();
  const track = { users: [owner.id, provider.id] };
  try {
    await providerProfile(provider.id);
    const { request } = await signedCollaboration(owner, provider);
    const rows = events(`name = 'agreement_signed' and (properties->>'requestId') = '${request.id}'`);
    assert.equal(rows.length, 2, "Two parties, two events, on the same version");
    assert.deepEqual(rows.map((row) => row.actor_id).sort(), [owner.id, provider.id].sort());
    assert.deepEqual(rows.map((row) => row.keys), [["requestId", "version"], ["requestId", "version"]],
      "Both signature events carry exactly the sorted key pair requestId and version");
    assert.deepEqual([...new Set(rows.map((row) => props(row).version))], [1], "Both signatures belong to version 1");

    // An amendment supersedes version 1 and reopens the request unsigned, so version 2 needs both parties
    // again (0008_agreements.sql:548-550) and contributes two more signature events. The terms object is
    // built ONCE: paidTerms() stamps deadlines from futureDeadline(), a millisecond-precision clock
    // (this file's :14), so a second call produces terms that differ from the drafted ones and
    // 0008_agreements.sql:508 rejects the counter-signature outright.
    const changed = paidTerms({ revisionLimit: 2 });
    const amendedRes = await call("agreement.amend", owner.token, signInput(request.id, request.version, changed));
    assert.equal(amendedRes.status, 200, await amendedRes.clone().text());
    const amended = await payload(amendedRes);
    assert.equal(amended.agreement.version, 2, "The amendment opens an unsigned version 2");
    const providerRes = await call("agreement.sign", provider.token,
      signInput(request.id, amended.requestVersion, changed));
    assert.equal(providerRes.status, 200, await providerRes.clone().text());
    const providerBody = await payload(providerRes);
    assert.equal(providerBody.agreement.status, "draft", "One signature on a fresh version leaves it unsigned");
    const ownerRes = await call("agreement.sign", owner.token,
      signInput(request.id, providerBody.requestVersion, changed));
    assert.equal(ownerRes.status, 200, await ownerRes.clone().text());
    assert.equal((await payload(ownerRes)).agreement.status, "signed", "The second signature activates version 2");
    const versions = events(`name = 'agreement_signed' and (properties->>'requestId') = '${request.id}'`)
      .map((row) => props(row).version).sort((a, b) => a - b);
    assert.deepEqual(versions, [1, 1, 2, 2], "One signature event per party per version");
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("submission replacement emits each new version and completion emits once", async () => {
  const owner = await user();
  const provider = await user();
  const track = { users: [owner.id, provider.id] };
  try {
    await providerProfile(provider.id);
    const { request } = await signedCollaboration(owner, provider);
    const fileOne = await uploadDeliverable(provider, request.id, "cut-one.png");
    const created = await payload(await call("submission.create", provider.token,
      submissionCreateInput(request.id, "First delivery", [fileOne])));
    const confirmed = await payload(await call("request.complete", provider.token,
      completeInput(request.id, created.requestVersion)));
    const fileTwo = await uploadDeliverable(provider, request.id, "cut-two.png");
    const replaced = await payload(await call("submission.replace", provider.token,
      submissionReplaceInput(request.id, created.submission.id, confirmed.requestVersion, "Second delivery", [fileTwo])));
    const reconfirmed = await payload(await call("request.complete", provider.token,
      completeInput(request.id, replaced.requestVersion)));
    const done = await payload(await call("request.complete", owner.token,
      completeInput(request.id, reconfirmed.requestVersion)));
    assert.equal(done.request.status, "completed");

    const rows = events(`name = 'submission_created' and (properties->>'requestId') = '${request.id}'`);
    assert.equal(rows.length, 2, "One event per new version, including the replacement");
    assert.deepEqual(rows.map((row) => props(row).version), [1, 2], "Each version is emitted once and in order");
    assert.deepEqual(rows.map((row) => row.keys), [["requestId", "version"], ["requestId", "version"]]);
    assert.equal(countEvents(`name = 'collaboration_completed' and (properties->>'requestId') = '${request.id}'`), 1,
      "Completion is recorded once even though both parties confirmed twice across a replacement");
    const [completion] = events(`name = 'collaboration_completed' and (properties->>'requestId') = '${request.id}'`);
    assert.equal(completion.actor_id, null, "Completion analytics stay anonymous");
    assert.deepEqual(completion.keys, ["requestId"]);
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("reviews reports and blocks emit exact properties", async () => {
  const owner = await user();
  const provider = await user();
  const stranger = await user();
  const track = { users: [owner.id, provider.id, stranger.id], cases: [], reviews: [] };
  try {
    const profile = await providerProfile(provider.id);
    const { request } = await signedCollaboration(owner, provider);
    const completed = await completeCollaboration(owner, provider, request);
    const review = await payload(await call("review.create", owner.token,
      { requestId: completed.id, rating: 5, comment: "Delivered on time" }));
    track.reviews.push(review.review.id);
    const [reviewEvent] = events(`name = 'review_created' and actor_id = '${owner.id}'`);
    assert.deepEqual(reviewEvent.keys, ["rating", "requestId"]);
    assert.equal(props(reviewEvent).rating, 5);
    assert.equal(props(reviewEvent).requestId, completed.id);

    const reported = await payload(await call("report.create", owner.token, {
      subjectType: "profile", subjectId: profile.id, reason: "harassment", details: "Synthetic private detail text",
    }));
    track.cases.push(reported.report.id);
    const [reportEvent] = events(`name = 'report_created' and actor_id = '${owner.id}'`);
    assert.deepEqual(reportEvent.keys, ["reason", "subjectType"]);
    assert.equal(props(reportEvent).reason, "harassment", "The enum reason is emitted");
    assert.equal(reportEvent.properties.includes("Synthetic private detail text"), false,
      "The free-text details must never reach an analytics row");
    assert.equal(reportEvent.properties.includes(profile.id), false, "The reported subject id is not part of the event");

    const blocked = await call("block.create", provider.token, { blockedUserId: stranger.id, action: "create" });
    assert.equal(blocked.status, 201, await blocked.clone().text());
    const blockRows = events(`name = 'block_created' and actor_id = '${provider.id}'`);
    assert.equal(blockRows.length, 1);
    // The plan's event table listed block_created with no properties, but 0009_trust.sql:470-471 has shipped
    // it with blockedUserId since Task 9, and marketplace-trust.test.mjs:494 counts that row, asserted at
    // :496 — it never reads the properties. This test is the only place the payload itself is pinned, at
    // :374-375 below; 0012 therefore does not redefine marketplace_block_write at all.
    assert.deepEqual(blockRows[0].keys, ["blockedUserId"], "block_created names the blocked account");
    assert.equal(props(blockRows[0]).blockedUserId, stranger.id, "The payload value is the blocked user id");
    const removed = await call("block.remove", provider.token, { blockedUserId: stranger.id, action: "remove" });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.equal(countEvents(`name = 'block_created' and actor_id = '${provider.id}'`), 1, "Unblocking emits nothing");
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("verification decisions emit only the case id", async () => {
  const moderator = await user({ role: "moderator" });
  const approved = await user();
  const rejected = await user();
  const track = { users: [moderator.id, approved.id, rejected.id], cases: [] };
  try {
    const approvedCase = await verificationCase(approved.id);
    const rejectedCase = await verificationCase(rejected.id);
    track.cases.push(approvedCase.id, rejectedCase.id);
    const first = await call("admin.verification.decide", moderator.token,
      { caseId: approvedCase.id, decision: "approved", reason: "" });
    assert.equal(first.status, 200, await JSON.stringify(await first.clone().json()));
    const second = await payload(await call("admin.verification.decide", moderator.token,
      { caseId: rejectedCase.id, decision: "rejected", reason: "Documents were unreadable" }));
    assert.equal(second.verification.status, "rejected");

    const rows = events(`name like 'verification_%' and actor_id = '${moderator.id}'`);
    assert.deepEqual(rows.map((row) => row.name).sort(), ["verification_approved", "verification_rejected"]);
    for (const row of rows) {
      assert.deepEqual(row.keys, ["caseId"], "A verification decision event carries the case id and nothing else");
      assert.equal(row.properties.includes(approved.id), false, "No user id may appear in a verification event");
      assert.equal(row.properties.includes(rejected.id), false, "No user id may appear in a verification event");
      assert.equal(row.properties.includes("unreadable"), false, "The decision reason stays out of analytics");
    }
    assert.equal(props(rows.find((row) => row.name === "verification_approved")).caseId, approvedCase.id);
    assert.equal(props(rows.find((row) => row.name === "verification_rejected")).caseId, rejectedCase.id);
  } finally {
    await purgeMetrics(track);
  }
});

// ---------------------------------------------------------------------------
// Pilot measures
// ---------------------------------------------------------------------------

hostedCase("seven-day response rate uses aged requests and exact response timestamps", async () => {
  const owner = await user();
  const prompt = await user();
  const silent = await user();
  const late = await user();
  const fresh = await user();
  const track = { users: [owner.id, prompt.id, silent.id, late.id, fresh.id] };
  try {
    for (const provider of [prompt, silent, late, fresh]) await providerProfile(provider.id);
    const answered = await sentRequest(owner, prompt);
    const unanswered = await sentRequest(owner, silent);
    const respondedLate = await sentRequest(owner, late);
    const tooYoung = await sentRequest(owner, fresh);

    const day = 86_400_000;
    const sendRows = new Map(events(`name = 'request_sent' and actor_id = '${owner.id}'`).map((row) => [props(row).requestId, row]));
    for (const [requestId, row] of sendRows) ageEvent(row.id, 8 * day);
    // A response inside the window counts; one nine days after the send does not; a request only
    // six days old is not in the denominator at all; silence stays in the denominator.
    const accept = await call("request.transition", prompt.token,
      { requestId: answered.request.id, action: "accept", expectedVersion: answered.request.version });
    assert.equal(accept.status, 200, await accept.clone().text());
    ageEvent(events(`name = 'request_responded' and actor_id = '${prompt.id}'`)[0].id, 2 * day);
    await call("request.transition", late.token,
      { requestId: respondedLate.request.id, action: "decline", expectedVersion: respondedLate.request.version });
    ageEvent(events(`name = 'request_responded' and actor_id = '${late.id}'`)[0].id, 9 * day);
    const freshSend = sendRows.get(tooYoung.request.id);
    ageEvent(freshSend.id, 6 * day);
    await call("request.transition", fresh.token,
      { requestId: tooYoung.request.id, action: "accept", expectedVersion: tooYoung.request.version });

    const [measure] = linkedQuery(`
      with sent as (
        select properties->>'requestId' as request_id, min(created_at) as sent_at
        from public.analytics_events where name = 'request_sent'
          and (properties->>'requestId') in ('${answered.request.id}','${unanswered.request.id}','${respondedLate.request.id}','${tooYoung.request.id}')
        group by 1
      ), responded as (
        select properties->>'requestId' as request_id, min(created_at) as responded_at
        from public.analytics_events where name = 'request_responded'
          and properties->>'decision' in ('accept','decline')
          and (properties->>'requestId') in ('${answered.request.id}','${unanswered.request.id}','${respondedLate.request.id}','${tooYoung.request.id}')
        group by 1
      )
      select count(*) filter (where sent_at <= now() - interval '7 days') as denominator,
        count(*) filter (where sent_at <= now() - interval '7 days' and responded_at is not null
          and responded_at between sent_at and sent_at + interval '7 days') as numerator
      from sent left join responded using (request_id);
    `);
    assert.equal(measure.denominator, 3, "Only requests sent at least seven days ago are in the denominator");
    assert.equal(measure.numerator, 1, "Only a response inside the seven-day window is in the numerator");
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("completion review and repeat-collaboration measures use current private rows", async () => {
  const owner = await user();
  const provider = await user();
  const track = { users: [owner.id, provider.id], reviews: [] };
  try {
    await providerProfile(provider.id);
    const first = await signedCollaboration(owner, provider);
    const firstDone = await completeCollaboration(owner, provider, first.request);
    // A second brief is required: one_open_request_per_pair (0007:27) blocks a duplicate on the brief.
    const second = await signedCollaboration(owner, provider);
    const secondDone = await completeCollaboration(owner, provider, second.request);
    for (const [request, rater, subject] of [
      [firstDone, owner, provider], [firstDone, provider, owner], [secondDone, owner, provider],
    ]) {
      const created = await call("review.create", rater.token,
        { requestId: request.id, rating: 4, comment: "Synthetic" });
      assert.equal(created.status, 201, await created.clone().text());
      track.reviews.push((await payload(created)).review.id);
    }

    const [measure] = linkedQuery(`
      with completed as (
        select r.id, r.sender_id, r.recipient_user_id
        from public.requests r
        where r.status = 'completed' and (r.sender_id = '${owner.id}' or r.recipient_user_id = '${owner.id}')
      ), both_reviewed as (
        select c.id from completed c
          join public.reviews a on a.request_id = c.id and a.author_id = c.sender_id and a.status = 'published'
          join public.reviews b on b.request_id = c.id and b.author_id = c.recipient_user_id and b.status = 'published'
      ), pairs as (
        select sender_id, recipient_user_id, count(*)::int as completions from completed
        group by 1, 2 having count(*) > 1
      )
      select (select count(*)::int from completed) as completed_requests,
        (select count(*)::int from both_reviewed) as fully_reviewed,
        (select count(*)::int from pairs) as repeat_pairs,
        (select coalesce(sum(completions), 0)::int from pairs) as repeat_completions;
    `);
    assert.equal(measure.completed_requests, 2, "Two completed requests count separately");
    assert.equal(measure.fully_reviewed, 1, "Only the request reviewed by both participants counts");
    assert.equal(measure.repeat_pairs, 1, "The same pair completing twice is one repeat collaboration");
    assert.equal(measure.repeat_completions, 2, "Repeat collaborations count the work, not the pair twice");
    assert.equal(countEvents(`name = 'collaboration_completed' and (properties->>'requestId') in ('${firstDone.id}','${secondDone.id}')`), 2,
      "The measure reads private rows; the events must still agree with them");
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("accepted-to-signed and submitted-to-completed rates use current agreement and submission versions", async () => {
  const owner = await user();
  const both = await user();
  const pending = await user();
  const amended = await user();
  const delivered = await user();
  const track = { users: [owner.id, both.id, pending.id, amended.id, delivered.id] };
  try {
    for (const provider of [both, pending, amended, delivered]) await providerProfile(provider.id);
    const signedPair = await signedCollaboration(owner, both);
    const unsigned = await acceptedRequest(owner, pending);
    const unsignedDraft = await signedCollaboration(owner, amended);
    const amendment = await call("agreement.amend", owner.token,
      signInput(unsignedDraft.request.id, unsignedDraft.request.version, paidTerms({ revisionLimit: 2 })));
    assert.equal(amendment.status, 200, await amendment.clone().text());
    const submitted = await signedCollaboration(owner, delivered);
    const file = await uploadDeliverable(delivered, submitted.request.id);
    await call("submission.create", delivered.token, submissionCreateInput(submitted.request.id, "Delivered", [file]));

    const [measure] = linkedQuery(`
      with accepted as (
        select r.id from public.requests r
        where r.sender_id = '${owner.id}' and r.status in ('agreement_pending','active','submitted','completed')
      ), current_version as (
        select distinct on (a.request_id) a.request_id, a.status, a.sender_signed_at, a.recipient_signed_at
        from public.agreements a join accepted on accepted.id = a.request_id
        order by a.request_id, a.version desc
      ), submissions as (
        select r.id, exists (select 1 from public.submissions s where s.request_id = r.id and s.replaced_at is null) as has_current,
          r.status = 'completed' as completed
        from public.requests r where r.sender_id = '${owner.id}'
      )
      select (select count(*)::int from accepted) as accepted_requests,
        (select count(*)::int from current_version
          where status = 'signed' and sender_signed_at is not null and recipient_signed_at is not null) as fully_signed,
        (select count(*)::int from submissions where has_current) as submitted_requests,
        (select count(*)::int from submissions where has_current and completed) as completed_submissions;
    `);
    assert.equal(measure.accepted_requests, 4, "All four requests are past the accept step");
    assert.equal(measure.fully_signed, 2,
      "The accepted but unsigned request and the request whose current version is an unsigned amendment do not count");
    assert.equal(measure.submitted_requests, 1, "Only the request with a current submission is in that denominator");
    assert.equal(measure.completed_submissions, 0, "A submission that was never completed is not counted as work finished");

    const [agreementState] = linkedQuery(`
      select count(*)::int as versions,
        count(*) filter (where version = (select max(version) from public.agreements a2 where a2.request_id = a.request_id)
          and status = 'signed') as current_signed
      from public.agreements a where request_id = '${unsignedDraft.request.id}';
    `);
    assert.equal(agreementState.current_signed, 0, "The amended version is the current row and it is unsigned");
    assert.equal(unsigned.request.status, "agreement_pending",
      "An accepted request with no signature yet is in the accepted denominator but not the signed numerator");
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("supply coverage uses current verified public profiles grouped by role city and language", async () => {
  const first = await user();
  const second = await user();
  const unverified = await user({ approved: false });
  const track = { users: [first.id, second.id, unverified.id] };
  try {
    await providerProfile(first.id, { city: "Hyderabad" });
    await providerProfile(second.id, { city: "Mumbai" });
    const quietProfile = await providerProfile(unverified.id, { city: "Hyderabad" });
    linkedQuery(`update public.marketplace_users set verification_status = 'pending' where id = '${unverified.id}';`);

    const rows = linkedQuery(`
      select r.role_id, p.city, lower(lang.language) as language, count(distinct p.user_id)::int as members
      from public.talent_profiles p
        join public.marketplace_users u on u.id = p.user_id
        join public.profile_roles r on r.profile_id = p.id
        cross join lateral unnest(p.languages) as lang(language)
      where p.visibility = 'public' and u.verification_status = 'approved'
        and u.suspended_at is null and u.deletion_requested_at is null and u.deletion_completed_at is null
        and p.user_id in (${ul([first.id, second.id, unverified.id])})
      group by 1, 2, 3 order by 1, 2, 3;
    `);
    assert.equal(rows.length, 4, "Two verified providers x two languages each; the pending member is excluded");
    assert.deepEqual([...new Set(rows.map((row) => row.role_id))], ["voice-over-reader"]);
    assert.deepEqual(rows.map((row) => `${row.city}/${row.language}`), [
      "Hyderabad/english", "Hyderabad/hindi", "Mumbai/english", "Mumbai/hindi",
    ]);
    assert.deepEqual([...new Set(rows.map((row) => row.members))], [1], "Each cell counts one distinct member");
    assert.equal(rows.some((row) => row.city === "Hyderabad" && row.members === 2), false,
      "An unverified profile must not inflate a coverage cell");
    const [stored] = linkedQuery(`select city, languages::text as languages from public.talent_profiles where id = '${quietProfile.id}';`);
    assert.equal(stored.city, "Hyderabad", "The excluded row is real, so the exclusion is what removed it");
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("trust response and handling measures use enum reasons and private audit timestamps", async () => {
  const moderator = await user({ role: "moderator" });
  const reporter = await user();
  const subject = await user();
  const approved = await user();
  const rejected = await user();
  const track = { users: [moderator.id, reporter.id, subject.id, approved.id, rejected.id], cases: [] };
  try {
    const profile = await providerProfile(subject.id);
    const approvedCase = await verificationCase(approved.id);
    const rejectedCase = await verificationCase(rejected.id);
    track.cases.push(approvedCase.id, rejectedCase.id);
    await call("admin.verification.decide", moderator.token, { caseId: approvedCase.id, decision: "approved", reason: "" });
    await call("admin.verification.decide", moderator.token, { caseId: rejectedCase.id, decision: "rejected", reason: "Blurry document" });

    const reported = await payload(await call("report.create", reporter.token, {
      subjectType: "profile", subjectId: profile.id, reason: "payment_scam", details: "Private account details here",
    }));
    track.cases.push(reported.report.id);
    const resolved = await call("admin.report.resolve", moderator.token,
      { caseId: reported.report.id, status: "resolved", resolution: "Checked and addressed" });
    assert.equal(resolved.status, 200, await JSON.stringify(await resolved.clone().json()));
    linkedQuery(`update public.audit_events set created_at = created_at - interval '30 hours'
      where actor_id = '${reporter.id}' and action = 'report.create';`);

    const [measure] = linkedQuery(`
      with decisions as (
        select count(*) filter (where status = 'approved') as approved,
          count(*) filter (where status = 'rejected') as rejected, count(*)::int as decided
        from public.verification_cases where id in (${ul([approvedCase.id, rejectedCase.id])})
      ), report_pair as (
        -- Pair on the case identity, not the correlation: every HTTP request carries its own
        -- correlation_id, so the reporter's open row and the moderator's closing row never share one
        -- (the earlier version of this CTE joined on correlation_id and could only ever find zero
        -- pairs). 0011 writes the closing row as action 'report.' || status, i.e. 'report.resolved',
        -- with subject_type 'moderation_case' and subject_id the case id — the same identity
        -- 0009_trust.sql:397-399 records on the open row.
        select open.subject_id,
          min(open.created_at) over (partition by open.subject_id) as opened_at,
          first_value(closed.created_at) over (partition by open.subject_id order by closed.id) as resolved_at
        from public.audit_events open
          join public.audit_events closed
            on closed.subject_type = open.subject_type
           and closed.subject_id = open.subject_id
           and closed.action = 'report.resolved'
        where open.actor_id = '${reporter.id}' and open.action = 'report.create'
          and open.subject_type = 'moderation_case'
      )
      select decisions.approved, decisions.rejected, decisions.decided,
        (select count(*)::int from report_pair) as paired,
        (select count(*)::int from (select distinct opened_at, resolved_at,
            extract(epoch from (resolved_at - opened_at)) / 3600 as hours from report_pair) t where t.hours >= 29) as aged_over_29h,
        (select count(*)::int from public.audit_events where actor_id = '${moderator.id}'
          and metadata::text ilike '%private account details%') as leaked_details,
        (select count(*)::int from public.audit_events where actor_id = '${moderator.id}'
          and action = 'verification.rejected' and metadata->>'reason' = 'Blurry document') as audit_reason_rows,
        (select count(*)::int from public.analytics_events where name like 'verification_%'
          and properties::text ilike '%blurry document%') as analytics_reason_leak
      from decisions;
    `);
    assert.deepEqual([measure.approved, measure.rejected, measure.decided], [1, 1, 2],
      "Verification rates come from the decision column, one approved and one rejected");
    assert.equal(measure.paired, 1, "The report has an open and a closing audit row in the same correlation");
    assert.equal(measure.aged_over_29h, 1, "Response time is measured between private audit timestamps");
    assert.equal(measure.leaked_details, 0, "Audit rows must not carry the reporter's free text");
    // The moderator's reason belongs in one place: audit_events is the private moderator trail and
    // 0011_jobs_worker.sql:407-409 writes the submitted reason into it on purpose. Proving its presence
    // there is what makes the analytics-side half of this pair mean anything — a leak into the table every
    // trust measure aggregates would otherwise be indistinguishable from a case that never recorded it.
    assert.equal(measure.audit_reason_rows, 1, "The rejected case records its free-text reason in the private audit row");
    assert.equal(measure.analytics_reason_leak, 0, "The same reason never reaches analytics_events");

    // A count compared against zero is always true, so the earlier form of this check proved nothing. This
    // case never blocks anyone, so the meaningful assertion is that no block audit trail is attributed to
    // its actors; the block emission contract itself lives in the block_created case above.
    const [stray] = linkedQuery(`select count(*)::int as actions from public.audit_events
      where action like 'block.%' and actor_id in (${ul(track.users)});`);
    assert.equal(stray.actions, 0, "A case that blocks nobody must leave no block audit rows");
    const eventKeys = events(`actor_id in (${ul([moderator.id, reporter.id])})`).map((row) => `${row.name}:${row.keys.join("+")}`);
    assert.deepEqual(eventKeys.sort(), ["report_created:reason+subjectType",
      "verification_approved:caseId", "verification_rejected:caseId"],
      "Trust measures are computed from enum reasons and case ids, never from content");
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("time to first response reports median and p90", async () => {
  const owner = await user();
  const track = { users: [owner.id] };
  try {
    const hours = [1, 2, 3, 4, 20];
    // One instant anchors every row in this fixture. The measured span is the difference between two
    // updates, so a shared anchor makes it exactly the requested hours; two server-side now() calls would
    // add the seconds each hosted statement takes, which is what made the median 3.0014 instead of 3.
    const anchor = Date.now();
    const requests = [];
    for (let index = 0; index < hours.length; index += 1) {
      const provider = await user();
      track.users.push(provider.id);
      await providerProfile(provider.id);
      const { request } = await sentRequest(owner, provider);
      const responded = await call("request.transition", provider.token,
        { requestId: request.id, action: "accept", expectedVersion: request.version });
      assert.equal(responded.status, 200, await responded.clone().text());
      const send = events(`name = 'request_sent' and actor_id = '${owner.id}' and (properties->>'requestId') = '${request.id}'`)[0];
      anchorEvent(anchor, send.id, 30 * 86_400_000);
      const reply = events(`name = 'request_responded' and actor_id = '${provider.id}'`)[0];
      anchorEvent(anchor, reply.id, (30 * 86_400 - hours[index] * 3600) * 1000);
      requests.push(request);
    }
    const ids = requests.map((row) => `'${row.id}'`).join(",");

    const [measure] = linkedQuery(`
      with sent as (
        select properties->>'requestId' as request_id, min(created_at) as sent_at
        from public.analytics_events where name = 'request_sent' and (properties->>'requestId') in (${ids}) group by 1
      ), first_response as (
        select properties->>'requestId' as request_id, min(created_at) as responded_at
        from public.analytics_events where name = 'request_responded' and (properties->>'requestId') in (${ids}) group by 1
      ), elapsed as (
        select extract(epoch from (responded_at - sent_at)) / 3600 as hours
        from sent join first_response using (request_id)
      )
      select count(*)::int as samples,
        percentile_cont(0.5) within group (order by hours) as median_hours,
        percentile_cont(0.9) within group (order by hours) as p90_hours,
        avg(hours) as mean_hours, max(hours) as max_hours from elapsed;
    `);
    assert.equal(measure.samples, hours.length, "Every responded request contributes one elapsed sample");
    assert.equal(Number(measure.median_hours), 3, "The median is the middle sample, not the mean");
    assert.notEqual(Number(measure.mean_hours), Number(measure.median_hours),
      "The fixture proves median and average differ, so an average cannot stand in for the median");
    assert.ok(Number(measure.p90_hours) >= 4 && Number(measure.p90_hours) <= 20,
      `p90 must sit between the 90th sample and the maximum, got ${measure.p90_hours}`);

    // A second, later response on one request must not move the number: first response only.
    const target = requests[0];
    const [before] = linkedQuery(`select count(*)::int as total from public.analytics_events
      where name = 'request_responded' and (properties->>'requestId') = '${target.id}';`);
    assert.equal(before.total, 1);
    linkedQuery(`insert into public.analytics_events (actor_id, name, properties, created_at)
      select actor_id, 'request_responded', properties, created_at + interval '10 hours'
      from public.analytics_events where name = 'request_responded' and (properties->>'requestId') = '${target.id}';`);
    const [after] = linkedQuery(`
      with first_response as (
        select properties->>'requestId' as request_id, min(created_at) as responded_at
        from public.analytics_events where name = 'request_responded' and (properties->>'requestId') in (${ids}) group by 1
      )
      select round((extract(epoch from (responded_at - (
        select min(created_at) from public.analytics_events where name = 'request_sent'
          and (properties->>'requestId') = first_response.request_id))) / 3600)::numeric, 3) as hours
      from first_response where request_id = '${target.id}';
    `);
    assert.equal(Number(after.hours), 1, "A duplicate later response cannot change time to first response");
  } finally {
    await purgeMetrics(track);
  }
});

// ---------------------------------------------------------------------------
// Replay and content safety
// ---------------------------------------------------------------------------

hostedCase("failed and idempotently replayed mutations emit no additional events", async () => {
  const owner = await user();
  const provider = await user();
  const track = { users: [owner.id, provider.id] };
  try {
    await providerProfile(provider.id);
    const key = randomUUID();
    const before = countEvents(`actor_id = '${owner.id}'`);
    const brief = await publishBrief(owner, validBrief({ title: "First attempt title" }), key);
    assert.equal(countEvents(`name = 'brief_published' and actor_id = '${owner.id}'`) - before, 1);
    const [briefs] = linkedQuery(`select count(*)::int as total from public.briefs where owner_id = '${owner.id}';`);
    assert.equal(briefs.total, 1);

    const replay = await call("brief.create", owner.token, validBrief({ title: "First attempt title" }), key);
    assert.equal(replay.status, 201, await replay.clone().text());
    const replayBody = await payload(replay);
    assert.equal(replayBody.brief.id, brief.id, "The replay returns the original row");
    assert.equal(countEvents(`name = 'brief_published' and actor_id = '${owner.id}'`), before + 1,
      "A replay returns the cached result and emits nothing new");

    const conflicting = await call("brief.create", owner.token, validBrief({ title: "Different title" }), key);
    await expectError(conflicting, 409, "idempotency_conflict");
    assert.equal(countEvents(`name = 'brief_published' and actor_id = '${owner.id}'`), before + 1,
      "A refused replay must not emit either; the transaction rolled back");
    const [afterConflict] = linkedQuery(`select count(*)::int as total from public.briefs where owner_id = '${owner.id}';`);
    assert.equal(afterConflict.total, 1, "The rolled back attempt left no brief row");

    // A mutation that fails inside the body emits nothing at all.
    await expectError(await call("request.create", owner.token,
      { briefId: randomUUID(), recipientUserId: provider.id }), 404, "brief_not_found");
    assert.equal(countEvents(`name = 'request_sent' and actor_id = '${owner.id}'`), 0,
      "A request that was never created cannot have been sent");
  } finally {
    await purgeMetrics(track);
  }
});

hostedCase("analytics properties contain no private text media paths or payment fields", async () => {
  const owner = await user();
  const provider = await user();
  const track = { users: [owner.id, provider.id], reviews: [], cases: [] };
  try {
    const profile = await providerProfile(provider.id);
    const { request, terms } = await signedCollaboration(owner, provider);
    const completed = await completeCollaboration(owner, provider, request);
    const review = await payload(await call("review.create", owner.token,
      { requestId: completed.id, rating: 5, comment: "Private praise that must stay in the reviews table" }));
    track.reviews.push(review.review.id);
    const reported = await payload(await call("report.create", provider.token, {
      subjectType: "profile", subjectId: profile.id, reason: "other", details: "Private grievance text",
    }));
    track.cases.push(reported.report.id);

    const privateText = ["Private praise", "Private grievance", "Delivery", "One edited 60-second reel",
      "Bank transfer", "INR", "Rough cut", `${provider.id}/`, "deliverables-private"];
    const rows = events(`actor_id in (${ul([owner.id, provider.id])})
      or (properties->>'requestId') = '${request.id}'`);
    assert.ok(rows.length >= 6, `Expected the full collaboration trail, got ${rows.map((row) => row.name).join(",")}`);
    // Table-wide, not fixture-scoped: a leak that landed on a row this case cannot attribute is still a
    // leak, and the needles below are phrases only this fixture produces.
    const [globalLeak] = linkedQuery(`
      select coalesce(string_agg(distinct name, ','), '') as names from public.analytics_events
      where properties::text ilike '%Private praise%' or properties::text ilike '%Private grievance%'
        or properties::text ilike '%One edited 60-second reel%' or properties::text ilike '%Rough cut%'
        or properties::text ilike '%deliverables-private%' or properties::text like '%${provider.id}/%';
    `);
    assert.equal(globalLeak.names, "", `Analytics rows anywhere in the table carry fixture private text: ${globalLeak.names}`);
    const allowed = {
      agreement_signed: ["requestId", "version"],
      // Ships from 0009_trust.sql:470-471, not from 0012: the payload names the blocked account so the
      // trust measure can count blocks without reading their reason.
      block_created: ["blockedUserId"],
      brief_published: ["collaborationMode", "roleIds"],
      collaboration_completed: ["requestId"],
      report_created: ["reason", "subjectType"],
      request_responded: ["decision", "requestId"],
      request_sent: ["requestId"],
      review_created: ["rating", "requestId"],
      submission_created: ["requestId", "version"],
      verification_approved: ["caseId"],
      verification_rejected: ["caseId"],
    };
    const seen = new Set();
    for (const row of rows) {
      seen.add(row.name);
      assert.ok(Object.hasOwn(allowed, row.name), `Unexpected analytics family: ${row.name}`);
      assert.deepEqual(row.keys, allowed[row.name], `${row.name} must carry exactly the contracted keys`);
      for (const needle of privateText) {
        assert.equal(row.properties.includes(needle), false,
          `${row.name} leaked private content: ${needle}`);
      }
    }
    assert.deepEqual([...seen].sort(), ["agreement_signed", "brief_published", "collaboration_completed",
      "report_created", "request_responded", "request_sent", "review_created", "submission_created"],
      "The collaboration trail emits exactly the contracted families");
    // The API field is notes, the column is note (0008_agreements.sql:34 and :681-683 map
    // p_payload->>'notes' into it), so the probe reads the stored name.
    const [note] = linkedQuery(`select note from public.submissions where request_id = '${request.id}';`);
    assert.equal(note.note, "Delivery", "The note is private because it lives only in the submissions row");
  } finally {
    await purgeMetrics(track);
  }
});

finalResidueSweep();
