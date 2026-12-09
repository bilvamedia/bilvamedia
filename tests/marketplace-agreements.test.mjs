import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createServer } from "vite";
import {
  authenticatedDb, base, call, createPublicProfile, db, directRpc, expectError, fetchWithGatewayRetry,
  finalResidueSweep, get, hostedCase, linkedQuery, linkedQueryAsync, onePixelPng,
  payload, rpcArgs, seedProfileLinks, trackStorageObject, user,
} from "./marketplace-test-helpers.mjs";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const {
  agreementTermsSchema, agreementTermsForMode, submissionCreateInputSchema,
  submissionReplaceInputSchema, requestCompleteInputSchema, requestTransitionInputSchema,
} = await vite.ssrLoadModule("/marketplace/schemas.ts");
after(() => vite.close());

const futureDeadline = () => new Date(Date.now() + 30 * 86_400_000).toISOString();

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
const barterTerms = (overrides = {}) => ({
  deliverables: ["Cover song"],
  deadlines: [futureDeadline()],
  revisionLimit: 2,
  usageRights: "Private montage use",
  attribution: "Credit the singer",
  cancellationTerms: "Cancel before the edit begins",
  barter: { senderDeliverable: "Mixing feedback", recipientDeliverable: "Cover song" },
  ...overrides,
});
const skillTerms = (overrides = {}) => ({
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
  ...overrides,
});
const termsFor = (mode) => mode === "paid" ? paidTerms() : mode === "barter" ? barterTerms() : skillTerms();

const signInput = (requestId, expectedVersion, terms) => ({ requestId, expectedVersion, terms });
const submissionCreateInput = (requestId, notes, files) => ({ requestId, notes, files });
const submissionReplaceInput = (requestId, submissionId, expectedVersion, notes, files) => ({ requestId, submissionId, expectedVersion, notes, files });
const completeInput = (requestId, expectedVersion) => ({ requestId, expectedVersion });

async function providerProfile(userId) {
  const profile = await createPublicProfile(userId, {
    languages: ["English", "Hindi"], collaboration_modes: ["skill_exchange", "barter", "paid"],
  });
  await seedProfileLinks(profile.id, { roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"] });
  return profile;
}

async function publishedBrief(ownerId, mode) {
  const commercial = mode === "paid"
    ? { collaboration_mode: "paid", reciprocal_deliverable: null, budget_min: 1000, budget_max: 5000, currency: "INR", payment_channel: "Bank transfer outside Takeok" }
    : mode === "barter"
      ? { collaboration_mode: "barter", reciprocal_deliverable: "Mixing feedback", budget_min: null, budget_max: null, currency: null, payment_channel: null }
      : { collaboration_mode: "skill_exchange", reciprocal_deliverable: null, budget_min: null, budget_max: null, currency: null, payment_channel: null };
  const { data, error } = await db.from("briefs").insert({
    owner_id: ownerId, title: "Synthetic narration", description: "Narrate a synthetic documentary.",
    role_ids: ["voice-over-reader"], skill_ids: ["narrator-documentary"], deliverables: "One clean recording.",
    acceptance_criteria: "Clear audio.", deadline: "2099-12-31", city: "Hyderabad", remote: true,
    languages: ["English"], ...commercial,
    usage_rights: "Synthetic documentary", attribution: "Synthetic credit", revision_limit: 2,
    cancellation_terms: "Cancel before work begins.", visibility: "verified", status: "published",
  }).select("*").single();
  assert.equal(error, null);
  return data;
}

// Sent request: the owner has invited, the provider has not responded yet.
async function sentRequest(mode = "paid") {
  const sender = await user();
  const recipient = await user();
  const profile = await providerProfile(recipient.id);
  const brief = await publishedBrief(sender.id, mode);
  const created = await call("request.create", sender.token, { briefId: brief.id, recipientUserId: recipient.id });
  assert.equal(created.status, 201, await created.clone().text());
  return { sender, recipient, profile, brief, request: (await payload(created)).request };
}

// Agreement-pending request: brief owner sends, provider accepts.
async function openRequest(mode = "paid") {
  const context = await sentRequest(mode);
  const accepted = await call("request.transition", context.recipient.token, { requestId: context.request.id, action: "accept", expectedVersion: context.request.version });
  assert.equal(accepted.status, 200, await accepted.clone().text());
  return { ...context, request: (await payload(accepted)).request };
}

// Fully signed agreement: both participants sign the identical terms.
async function signedCollaboration(mode = "paid") {
  const context = await openRequest(mode);
  const terms = termsFor(mode);
  const firstResponse = await call("agreement.sign", context.sender.token, signInput(context.request.id, context.request.version, terms));
  assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
  const first = await payload(firstResponse);
  const secondResponse = await call("agreement.sign", context.recipient.token, signInput(context.request.id, first.requestVersion, terms));
  assert.equal(secondResponse.status, 200, await secondResponse.clone().text());
  const secondBody = await payload(secondResponse);
  const current = await (await get(`request.get&request_id=${context.request.id}`, context.sender.token)).json();
  assert.equal(current.request.status, "active");
  return { ...context, terms, draft: first.agreement, agreement: secondBody.agreement, request: current.request };
}

async function uploadDeliverable(provider, requestId, { mimeType = "image/png", filename = "scene.png", bytes = onePixelPng, sizeBytes = bytes.length, contentType = mimeType } = {}) {
  const response = await call("media.signUpload", provider.token, { bucket: "deliverables-private", requestId, filename, mimeType, sizeBytes });
  assert.equal(response.status, 200, await response.clone().text());
  const ticket = await payload(response);
  trackStorageObject("deliverables-private", ticket.path);
  const stored = await fetch(ticket.signedUrl, { method: "PUT", headers: { "Content-Type": contentType, "x-upsert": "false" }, body: bytes });
  assert.equal(stored.ok, true, `Synthetic deliverable PUT failed with HTTP ${stored.status}`);
  return { storagePath: ticket.path, filename, mimeType, sizeBytes };
}

const syntheticUuid = "00000000-0000-4000-8000-000000000000";

// ---------------------------------------------------------------------------
// Shared-schema unit tests (run hosted and local)
// ---------------------------------------------------------------------------

test("agreement terms schema is strict, Unicode-bounded, future-dated, and mode-specific", () => {
  assert.equal(agreementTermsSchema.safeParse(paidTerms()).success, true);
  assert.equal(agreementTermsSchema.safeParse(barterTerms()).success, true);
  assert.equal(agreementTermsSchema.safeParse(skillTerms()).success, true);
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), extra: true }).success, false, "Unknown top-level keys must be rejected");
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), paid: { ...paidTerms().paid, extra: 1 } }).success, false, "Unknown paid keys must be rejected");
  assert.equal(agreementTermsSchema.safeParse({ ...skillTerms(), barter: barterTerms().barter }).success, false, "Two mode keys must be rejected");
  assert.equal(agreementTermsSchema.safeParse({ deliverables: [], deadlines: [], revisionLimit: 0, usageRights: "u", attribution: "a", cancellationTerms: "c", paid: paidTerms().paid }).success, false, "Deliverables and deadlines cannot both be empty");
  // Paid commercial rules
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, settlementIsExternal: false } })).success, false);
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, amount: 0 } })).success, false);
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, amount: -5 } })).success, false);
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, amount: 10000000000 } })).success, false, "Amounts above 9999999999.99 must be rejected");
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, amount: 1.234 } })).success, false, "More than two decimals must be rejected");
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, amount: 1.25 } })).success, true);
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, currency: "USD" } })).success, false);
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, paymentChannel: "   " } })).success, false);
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, milestones: [] } })).success, false);
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, milestones: ["Same", "Same"] } })).success, false, "Duplicate milestones must be rejected");
  assert.equal(agreementTermsSchema.safeParse(paidTerms({ paid: { ...paidTerms().paid, milestones: Array.from({ length: 21 }, (_, i) => `m${i}`) } })).success, false);
  // Deliverable/mode rules
  assert.equal(agreementTermsSchema.safeParse({ ...barterTerms(), deliverables: [] }).success, false, "Barter requires deliverables");
  assert.equal(agreementTermsSchema.safeParse({ ...barterTerms(), barter: { senderDeliverable: "Only one" } }).success, false, "Barter needs both reciprocal keys");
  assert.equal(agreementTermsSchema.safeParse({ ...skillTerms(), deliverables: ["Something"] }).success, false, "Skill exchange forbids production deliverables");
  assert.equal(agreementTermsSchema.safeParse({ ...skillTerms(), skillExchange: { ...skillTerms().skillExchange, noProductionDeliverable: false } }).success, false);
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), deliverables: Array.from({ length: 21 }, (_, i) => `d${i}`) }).success, false);
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), deadlines: [] }).success, false, "At least one deadline is required");
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), deadlines: [Array(2).fill(futureDeadline())] }).success, false, "Duplicate deadlines must be rejected");
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), deadlines: ["2099-01-01T00:00:00.000Z", "2099-01-01T05:30:00+05:30"] }).success, false, "The same instant spelled in two offsets is still a duplicate deadline");
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), deadlines: ["2020-01-01T00:00:00.000Z"] }).success, false, "Past deadlines must be rejected");
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), deadlines: ["not-an-instant"] }).success, false);
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), deadlines: ["2099-02-30T18:30:00.000Z"] }).success, false, "Impossible dates must be rejected");
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), revisionLimit: -1 }).success, false);
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), revisionLimit: 21 }).success, false);
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), revisionLimit: 1.5 }).success, false);
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), usageRights: "a\0b" }).success, false, "Embedded NUL must be rejected");
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), usageRights: " " }).success, false);
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), attribution: "😀".repeat(500) }).success, true, "Attribution allows 500 Unicode code points");
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), attribution: "😀".repeat(501) }).success, false);
  assert.equal(agreementTermsSchema.safeParse({ ...paidTerms(), deliverables: [" reel ", "reel"] }).success, false, "Trimmed duplicate deliverables must be rejected");
  // Mode-bound schema used by the HTTP boundary
  assert.equal(agreementTermsForMode("paid").safeParse(paidTerms()).success, true);
  assert.equal(agreementTermsForMode("paid").safeParse(barterTerms()).success, false, "Barter terms cannot sign a paid brief");
  assert.equal(agreementTermsForMode("barter").safeParse(skillTerms()).success, false);
  assert.equal(agreementTermsForMode("skill_exchange").safeParse({ ...skillTerms(), deliverables: [] }).success, true);
});

test("Task 10 HTTP input schemas are strict and bounded", () => {
  const requestId = randomUUID();
  const file = { storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "scene.png", mimeType: "image/png", sizeBytes: onePixelPng.length };
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [file])).success, true);
  assert.equal(submissionCreateInputSchema.safeParse({ ...submissionCreateInput(requestId, "Notes", [file]), extra: 1 }).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "  ", [file])).success, false, "Blank notes must be rejected");
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "😀".repeat(4000), [])).success, true);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "😀".repeat(4001), [])).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "a\0b", [])).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", Array.from({ length: 21 }, (_, i) => ({ ...file, storagePath: `a/${i}.png` })))).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [file, { ...file }])).success, false, "Duplicate storage paths must be rejected");
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, storagePath: `${randomUUID()}/../x.png` }])).success, false, "Unsafe paths must be rejected");
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, storagePath: `${randomUUID()}\\x.png` }])).success, false, "Backslashes must be rejected");
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, storagePath: "" }])).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, mimeType: "image/gif" }])).success, false, "Only deliverable MIME types are allowed");
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, sizeBytes: 0 }])).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, sizeBytes: -1 }])).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, sizeBytes: 104857601 }])).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, sizeBytes: 1.5 }])).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, filename: "bad/name.png" }])).success, false, "Filenames cannot carry separators");
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, filename: "x".repeat(181) }])).success, false);
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ ...file, extra: true }])).success, false, "File entries are strict");
  assert.equal(submissionCreateInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [{ storagePath: file.storagePath }])).success, false, "File entries need every declaration");
  assert.equal(submissionReplaceInputSchema.safeParse(submissionReplaceInput(requestId, randomUUID(), 1, "Notes", [file])).success, true);
  assert.equal(submissionReplaceInputSchema.safeParse(submissionCreateInput(requestId, "Notes", [file])).success, false, "Replace requires submissionId and expectedVersion");
  for (const value of [0, -1, 1.5, 2147483648, "1", null]) {
    assert.equal(submissionReplaceInputSchema.safeParse(submissionReplaceInput(requestId, randomUUID(), value, "Notes", [])).success, false);
    assert.equal(requestCompleteInputSchema.safeParse(completeInput(requestId, value)).success, false);
  }
  assert.equal(requestCompleteInputSchema.safeParse({ ...completeInput(requestId, 1), extra: 1 }).success, false);
  assert.equal(requestCompleteInputSchema.safeParse(completeInput("not-a-uuid", 1)).success, false);
  assert.equal(requestTransitionInputSchema.safeParse({ requestId, action: "confirm_completion", expectedVersion: 1 }).success, false, "Generic transitions still reject confirm_completion");
});

// ---------------------------------------------------------------------------
// Hosted behavior
// ---------------------------------------------------------------------------

hostedCase("agreement actions reject unauthenticated, unverified, and inactive actors", async () => {
  const { sender, request } = await openRequest("paid");
  const pending = await user({ approved: false });
  const inactive = await user();
  await db.from("marketplace_users").update({ suspended_at: new Date().toISOString() }).eq("id", inactive.id);
  for (const action of ["agreement.sign", "agreement.amend", "submission.create", "submission.replace", "request.complete"]) {
    await expectError(await fetchWithGatewayRetry(`${base}?action=${action}`, {
      method: "POST", headers: { Authorization: "Bearer malformed", "Content-Type": "application/json" }, body: "{}",
    }), 401, "unauthorized");
    for (const actor of [pending, inactive]) {
      await expectError(await call(action, actor.token, signInput(request.id, 1, paidTerms())), 403,
        actor === pending ? "verification_required" : "account_suspended");
    }
  }
  for (const action of ["agreement.get", "submission.list"]) {
    await expectError(await fetchWithGatewayRetry(`${base}?action=${action}`, { headers: { Authorization: "Bearer malformed" } }), 401, "unauthorized");
    for (const actor of [pending, inactive]) {
      await expectError(await get(`${action}&request_id=${request.id}`, actor.token), 403,
        actor === pending ? "verification_required" : "account_suspended");
    }
  }
});

hostedCase("agreement reads require exactly one valid request_id and an authenticated participant", async () => {
  const { sender, request } = await signedCollaboration("paid");
  const outsider = await user();
  await expectError(await get("agreement.get", sender.token), 422, "validation_failed");
  await expectError(await fetchWithGatewayRetry(`${base}?action=agreement.get&request_id=${request.id}&request_id=${request.id}`, { headers: { Authorization: `Bearer ${sender.token}` } }), 422, "validation_failed", "duplicate request_id parameters are refused");
  await expectError(await fetchWithGatewayRetry(`${base}?action=submission.list&request_id=${request.id}&request_id=${request.id}`, { headers: { Authorization: `Bearer ${sender.token}` } }), 422, "validation_failed");
  await expectError(await get("agreement.get&request_id=not-a-uuid", sender.token), 422, "validation_failed");
  await expectError(await get(`agreement.get&request_id=${syntheticUuid}`, sender.token), 404, "request_not_found");
  await expectError(await get(`agreement.get&request_id=${request.id}`, outsider.token), 404, "request_not_found");
  await expectError(await get(`submission.list&request_id=${request.id}`, outsider.token), 404, "request_not_found");
  const fresh = await openRequest("paid");
  const empty = await (await get(`agreement.get&request_id=${fresh.request.id}`, fresh.sender.token)).json();
  assert.deepEqual(empty.agreement, null, "Unsigned requests expose no agreement");
  const listed = await (await get(`submission.list&request_id=${fresh.request.id}`, fresh.recipient.token)).json();
  assert.deepEqual(listed.submissions, []);
});

hostedCase("both signatures activate the collaboration and signing never rewrites terms", async () => {
  const { sender, recipient, request } = await openRequest("paid");
  const terms = paidTerms();
  const first = await payload(await call("agreement.sign", sender.token, signInput(request.id, request.version, terms)));
  assert.equal(first.ok, true);
  assert.equal(first.agreement.version, 1);
  assert.equal(first.agreement.status, "draft");
  assert.ok(first.agreement.senderSignedAt, "Sender signature recorded");
  assert.equal(first.agreement.recipientSignedAt, null);
  assert.equal(typeof first.requestVersion, "number");
  const pending = await (await get(`request.get&request_id=${request.id}`, recipient.token)).json();
  assert.equal(pending.request.status, "agreement_pending", "First signature does not activate");
  // Changed terms cannot close the draft; the stored draft is untouched.
  const wrongTerms = await call("agreement.sign", recipient.token, signInput(request.id, first.requestVersion, paidTerms({ revisionLimit: 2 })));
  await expectError(wrongTerms, 409, "version_conflict", "counter-signature must match the drafted terms");
  const stillDraft = await (await get(`agreement.get&request_id=${request.id}`, sender.token)).json();
  assert.equal(stillDraft.agreement.status, "draft");
  assert.equal(stillDraft.agreement.recipientSignedAt, null);
  const secondResponse = await call("agreement.sign", recipient.token, signInput(request.id, first.requestVersion, terms));
  assert.equal(secondResponse.status, 200, await secondResponse.clone().text());
  const second = await payload(secondResponse);
  assert.equal(second.agreement.status, "signed");
  assert.ok(second.agreement.recipientSignedAt);
  assert.deepEqual(second.agreement.terms, terms, "Stored terms match the signed terms");
  const active = await (await get(`request.get&request_id=${request.id}`, sender.token)).json();
  assert.equal(active.request.status, "active");
  assert.equal(active.request.version, second.requestVersion);
  // Once active, further signatures (identical or changed terms) are state violations.
  const resign = await call("agreement.sign", sender.token, signInput(request.id, active.request.version, terms));
  await expectError(resign, 409, "invalid_transition", "duplicate signature");
  const wrongState = await call("agreement.sign", recipient.token, signInput(request.id, active.request.version, paidTerms({ revisionLimit: 2 })));
  await expectError(wrongState, 409, "invalid_transition", "signing requires agreement_pending");
});

hostedCase("stale expected versions, nonparticipants, and unknown requests fail safely", async () => {
  const { sender, recipient, request } = await openRequest("paid");
  const outsider = await user();
  const moderator = await user({ role: "moderator" });
  await expectError(await call("agreement.sign", sender.token, signInput(request.id, 99, paidTerms())), 409, "version_conflict");
  await expectError(await call("agreement.sign", outsider.token, signInput(request.id, request.version, paidTerms())), 403, "forbidden");
  await expectError(await call("agreement.sign", moderator.token, signInput(request.id, request.version, paidTerms())), 403, "forbidden", "moderators cannot sign");
  await expectError(await call("agreement.sign", sender.token, signInput(syntheticUuid, 1, paidTerms())), 404, "request_not_found");
  await expectError(await call("request.complete", moderator.token, completeInput(request.id, request.version)), 403, "forbidden");
  await expectError(await call("submission.create", outsider.token, submissionCreateInput(request.id, "nope", [])), 403, "forbidden");
});

hostedCase("amendment supersedes the signed agreement and requires two new signatures", async () => {
  const { sender, recipient, request, terms } = await signedCollaboration("paid");
  const changed = paidTerms({ revisionLimit: 2, deliverables: ["Two edited reels"] });
  const amended = await payload(await call("agreement.amend", sender.token, signInput(request.id, request.version, changed)));
  assert.equal(amended.agreement.version, 2);
  assert.equal(amended.agreement.status, "draft");
  assert.equal(amended.agreement.senderSignedAt, null, "Amendment clears both signatures");
  assert.equal(amended.agreement.recipientSignedAt, null);
  const reverted = await (await get(`request.get&request_id=${request.id}`, sender.token)).json();
  assert.equal(reverted.request.status, "agreement_pending");
  const [history] = linkedQuery(`select status from public.agreements where request_id = '${request.id}' and version = 1`);
  assert.equal(history.status, "superseded", "Amendment supersedes the previously signed agreement");
  const current = await (await get(`agreement.get&request_id=${request.id}`, recipient.token)).json();
  assert.equal(current.agreement.id, amended.agreement.id, "agreement.get returns the latest version");
  assert.equal(current.agreement.version, 2);
  await expectError(await call("agreement.amend", recipient.token, signInput(request.id, reverted.request.version, changed)), 409, "invalid_transition", "amendment needs an active request");
  await expectError(await call("agreement.amend", recipient.token, signInput(request.id, reverted.request.version, paidTerms())), 409, "invalid_transition", "amendment cannot rewrite a draft");
  const resignedFirst = await payload(await call("agreement.sign", recipient.token, signInput(request.id, reverted.request.version, changed)));
  assert.equal(resignedFirst.agreement.recipientSignedAt !== null, true);
  const resigned = await payload(await call("agreement.sign", sender.token, signInput(request.id, resignedFirst.requestVersion, changed)));
  assert.equal(resigned.agreement.status, "signed");
  const activeAgain = await (await get(`request.get&request_id=${request.id}`, sender.token)).json();
  assert.equal(activeAgain.request.status, "active");
  assert.equal(activeAgain.request.version, resigned.requestVersion);
  // Amendment with identical terms is rejected.
  await expectError(await call("agreement.amend", sender.token, signInput(request.id, activeAgain.request.version, changed)), 409, "version_conflict", "amendment must change the terms");
});

hostedCase("amendment is denied while a cancellation is pending or the collaboration is closed", async () => {
  const { sender, recipient, request, terms } = await signedCollaboration("paid");
  const cancel = await call("request.transition", recipient.token, { requestId: request.id, action: "cancel", expectedVersion: request.version });
  assert.equal(cancel.status, 200, await cancel.clone().text());
  const cancelling = (await payload(cancel)).request;
  assert.equal(cancelling.cancellationRequestedBy, recipient.id);
  await expectError(await call("agreement.amend", sender.token, signInput(request.id, cancelling.version, paidTerms({ revisionLimit: 0 }))), 409, "invalid_transition", "no amendments while cancellation is pending");
  const declined = await sentRequest("paid");
  const declineResponse = await call("request.transition", declined.recipient.token, { requestId: declined.request.id, action: "decline", expectedVersion: declined.request.version });
  assert.equal(declineResponse.status, 200, await declineResponse.clone().text());
  const declinedBody = await payload(declineResponse);
  assert.equal(declinedBody.request.status, "declined", "Decline must close the request before signing is refused");
  await expectError(await call("agreement.sign", declined.sender.token, signInput(declined.request.id, declinedBody.request.version, paidTerms())), 409, "invalid_transition", "declined requests cannot be signed");
});

hostedCase("pending cancellation blocks a skill-exchange submission that needs no upload grant", async () => {
  const { sender, recipient, request } = await signedCollaboration("skill_exchange");
  const cancel = await call("request.transition", sender.token, { requestId: request.id, action: "cancel", expectedVersion: request.version });
  assert.equal(cancel.status, 200, await cancel.clone().text());
  const cancelling = (await payload(cancel)).request;
  assert.equal(cancelling.cancellationRequestedBy, sender.id);
  await expectError(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Submitting over a pending cancellation", [])), 409, "invalid_transition", "a grantless submission must not defeat a pending cancellation");
  const [state] = linkedQuery(`
    select r.status,
      (select count(*)::int from public.submissions s where s.request_id = r.id) as submissions
    from public.requests r where r.id = '${request.id}'`);
  assert.deepEqual(state, { status: "active", submissions: 0 }, "The refused submission left the collaboration active and empty");
});

hostedCase("pending cancellation blocks a paid submission even with a grant minted beforehand", async () => {
  const { sender, recipient, request } = await signedCollaboration("paid");
  const file = await uploadDeliverable(recipient, request.id, { filename: "cut-one.png" });
  const cancel = await call("request.transition", sender.token, { requestId: request.id, action: "cancel", expectedVersion: request.version });
  assert.equal(cancel.status, 200, await cancel.clone().text());
  const cancelling = (await payload(cancel)).request;
  assert.equal(cancelling.cancellationRequestedBy, sender.id);
  await expectError(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Delivering over a pending cancellation", [file])), 409, "invalid_transition", "an existing grant must not unlock a submission while cancellation is pending");
  const [state] = linkedQuery(`
    select r.status,
      (select count(*)::int from public.submissions s where s.request_id = r.id) as submissions,
      (select count(*)::int from public.media_upload_grants g where g.request_id = r.id and g.attached_at is not null) as attached
    from public.requests r where r.id = '${request.id}'`);
  assert.deepEqual(state, { status: "active", submissions: 0, attached: 0 }, "The refused submission consumed neither the request state nor the grant");
});

hostedCase("a pending cancellation also blocks minting a new deliverable upload grant", async () => {
  const { recipient, request } = await signedCollaboration("paid");
  const cancel = await call("request.transition", recipient.token, { requestId: request.id, action: "cancel", expectedVersion: request.version });
  assert.equal(cancel.status, 200, await cancel.clone().text());
  const cancelling = (await payload(cancel)).request;
  assert.equal(cancelling.cancellationRequestedBy, recipient.id);
  const denied = await call("media.signUpload", recipient.token, {
    bucket: "deliverables-private", requestId: request.id, filename: "cut-late.png",
    mimeType: "image/png", sizeBytes: onePixelPng.length,
  });
  await expectError(denied, 403, "forbidden", "the upload-side mirror must refuse while a cancellation is pending");
  const [grants] = linkedQuery(`select count(*)::int as grants from public.media_upload_grants where request_id = '${request.id}'`);
  assert.equal(grants.grants, 0, "The refused ticket created no grant row");
});

hostedCase("submitted work cannot advance while a cancellation is pending", async () => {
  const { sender, recipient, request } = await signedCollaboration("paid");
  const first = await uploadDeliverable(recipient, request.id, { filename: "cut-one.png" });
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "First delivery", [first])));
  const second = await uploadDeliverable(recipient, request.id, { filename: "cut-two.png" });
  // Reachable only through a legacy or hand-written row: the create guard above
  // keeps a pending cancellation and a submitted status mutually exclusive.
  linkedQuery(`update public.requests set cancellation_requested_by = '${sender.id}', version = version + 1, updated_at = now() where id = '${request.id}'`);
  const [pending] = linkedQuery(`select version from public.requests where id = '${request.id}'`);
  await expectError(await call("submission.replace", recipient.token, submissionReplaceInput(request.id, created.submission.id, pending.version, "Replace over a pending cancellation", [second])), 409, "invalid_transition", "replacement must respect a pending cancellation");
  await expectError(await call("request.complete", recipient.token, completeInput(request.id, pending.version)), 409, "invalid_transition", "completion must respect a pending cancellation");
  const [untouched] = linkedQuery(`
    select r.status,
      (select count(*)::int from public.submissions s where s.request_id = r.id) as submissions,
      (select count(*)::int from public.submission_files f where f.submission_id = '${created.submission.id}') as files
    from public.requests r where r.id = '${request.id}'`);
  assert.deepEqual(untouched, { status: "submitted", submissions: 1, files: 1 }, "Refused advances changed nothing");
  linkedQuery(`update public.requests set cancellation_requested_by = null, version = version + 1, updated_at = now() where id = '${request.id}'`);
  const [cleared] = linkedQuery(`select version from public.requests where id = '${request.id}'`);
  const confirmed = await payload(await call("request.complete", recipient.token, completeInput(request.id, cleared.version)));
  assert.equal(confirmed.awaitingOwnerConfirmation, true, "Clearing the pending cancellation restores two-sided completion");
  const completed = await payload(await call("request.complete", sender.token, completeInput(request.id, confirmed.requestVersion)));
  assert.equal(completed.request.status, "completed");
});

hostedCase("service writes cannot exceed the note and filename boundaries the HTTP contract enforces", async () => {
  const { recipient, request, agreement } = await signedCollaboration("paid");
  const file = await uploadDeliverable(recipient, request.id, { filename: "cut-one.png" });
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Boundary anchor", [file])));
  const boundaryCases = [
    [`insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by, replaced_at) values ('${request.id}', '${agreement.id}', ${agreement.version}, 900, 'oversized-' || repeat('x', 4200), '${recipient.id}', now())`, /submissions_note_check/],
    [`insert into public.submission_files (submission_id, storage_path, filename, mime_type, size_bytes) values ('${created.submission.id}', '${randomUUID()}/${randomUUID()}.png', 'bad:name.png', 'image/png', 68)`, /submission_files_filename_check/],
  ];
  for (const [statement, rejectedBy] of boundaryCases) {
    const attempt = await linkedQueryAsync(`${statement};`);
    const reported = `${attempt.stderr}\n${attempt.stdout}`;
    assert.notEqual(attempt.status, 0, `Boundary must reject: ${statement} (${reported})`);
    assert.match(reported, rejectedBy, `Boundary must be refused by ${rejectedBy.source}: ${reported}`);
  }
  const [survivors] = linkedQuery(`
    select (select count(*)::int from public.submissions where request_id = '${request.id}') as submissions,
      (select count(*)::int from public.submission_files where submission_id = '${created.submission.id}') as files`);
  assert.deepEqual(survivors, { submissions: 1, files: 1 }, "Rejected service writes inserted nothing");
  const [withinBounds] = linkedQuery(`
    insert into public.submission_files (submission_id, storage_path, filename, mime_type, size_bytes)
      values ('${created.submission.id}', '${randomUUID()}/${randomUUID()}.png', 'cut two.png', 'image/png', 68)
    returning filename`);
  assert.equal(withinBounds.filename, "cut two.png", "Spaces remain valid filenames; only the reserved separator is refused");
});

hostedCase("submission history is defensively capped and keeps the newest revisions", async () => {
  const { recipient, request, agreement } = await signedCollaboration("paid");
  const file = await uploadDeliverable(recipient, request.id, { filename: "cut-one.png" });
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Current delivery", [file])));
  linkedQuery(`
    insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by, replaced_at, created_at)
    select '${request.id}', '${agreement.id}', ${agreement.version}, n.n, 'archived ' || n.n, '${recipient.id}', now(),
      now() - make_interval(mins => 200 - n.n)
      from generate_series(2, 111) as n (n)`);
  const listed = await (await get(`submission.list&request_id=${request.id}`, recipient.token)).json();
  assert.equal(listed.submissions.length, 100, `Defensive cap must bound the history, saw ${listed.submissions.length}`);
  assert.equal(listed.submissions[0].id, created.submission.id, "The live submission heads the capped window");
  assert.equal(listed.submissions[1].version, 111, "The cap keeps the newest archived revisions");
  assert.equal(listed.submissions.at(-1).version, 13, "The cap drops the eleven oldest archived revisions");
});

// `version` restarts per agreement, so an amended agreement's live submission can carry a lower
// version than archived history under the superseded agreement. Ordering by version alone would let
// the defensive cap drop the one row the caller always needs.
hostedCase("the submissions cap cannot drop the current submission after an amendment", async () => {
  const { sender, recipient, request, agreement, terms } = await signedCollaboration("paid");
  const changed = paidTerms({ revisionLimit: 2, deliverables: ["Two edited reels"] });
  const amended = await payload(await call("agreement.amend", sender.token, signInput(request.id, request.version, changed)));
  const resignedFirst = await payload(await call("agreement.sign", recipient.token, signInput(request.id, amended.requestVersion, changed)));
  const resigned = await payload(await call("agreement.sign", sender.token, signInput(request.id, resignedFirst.requestVersion, changed)));
  assert.equal(resigned.agreement.version, 2);
  const active = await (await get(`request.get&request_id=${request.id}`, recipient.token)).json();
  assert.equal(active.request.status, "active");
  const file = await uploadDeliverable(recipient, request.id, { filename: "amended-cut.png" });
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Amended delivery", [file])));
  assert.equal(created.submission.version, 1, "The amended agreement restarts the revision sequence");
  assert.equal(created.submission.agreementVersion, 2);
  linkedQuery(`
    insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by, replaced_at)
    select '${request.id}', '${agreement.id}', 1, n.n, 'legacy ' || n.n, '${recipient.id}', now()
      from generate_series(1, 110) as n (n)`);
  const listed = await (await get(`submission.list&request_id=${request.id}`, recipient.token)).json();
  assert.equal(listed.submissions.length, 100, `Defensive cap must bound the history, saw ${listed.submissions.length}`);
  assert.equal(listed.submissions[0].id, created.submission.id, "The live submission must survive the cap");
  assert.equal(listed.submissions.slice(1).every((row) => row.replacedAt !== null), true, "Only archived revisions may fill the rest of the window");
});

hostedCase("blocking does not prevent agreements, submissions, or completion", async () => {
  const { sender, recipient, request } = await openRequest("barter");
  const terms = barterTerms();
  await db.from("blocks").insert({ blocker_id: sender.id, blocked_id: recipient.id });
  const first = await payload(await call("agreement.sign", sender.token, signInput(request.id, request.version, terms)));
  const second = await payload(await call("agreement.sign", recipient.token, signInput(request.id, first.requestVersion, terms)));
  assert.equal(second.agreement.status, "signed");
  const file = await uploadDeliverable(recipient, request.id);
  const created = await call("submission.create", recipient.token, submissionCreateInput(request.id, "Blocked but delivering", [file]));
  assert.equal(created.status, 201, await created.clone().text());
  const submitted = (await payload(created)).requestVersion;
  await expectError(await call("message.send", sender.token, { requestId: request.id, body: "Blocked message", clientMessageId: randomUUID() }), 403, "blocked", "messages remain blocked");
  const confirmed = await payload(await call("request.complete", recipient.token, completeInput(request.id, submitted)));
  assert.equal(confirmed.awaitingOwnerConfirmation, true);
  // Each response is a full representation of the collaboration: the composer reads messagingBlocked
  // from whatever body last arrived, so a write that omits it reopens a box the server has closed.
  assert.equal(confirmed.request.messagingBlocked, true, "the confirmation response must carry the block");
  const done = await payload(await call("request.complete", sender.token, completeInput(request.id, confirmed.requestVersion)));
  assert.equal(done.request.status, "completed");
  assert.equal(done.request.messagingBlocked, true, "the completion response must carry the block");
});

hostedCase("skill exchange agreements complete with zero-file submissions only", async () => {
  const { sender, recipient, request, terms } = await signedCollaboration("skill_exchange");
  await expectError(await call("media.signUpload", recipient.token, { bucket: "deliverables-private", requestId: request.id, filename: "clip.png", mimeType: "image/png", sizeBytes: onePixelPng.length }), 403, "forbidden", "skill exchange grants no deliverable uploads");
  await expectError(await call("submission.create", recipient.token, submissionCreateInput(request.id, "With a file", [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "clip.png", mimeType: "image/png", sizeBytes: onePixelPng.length }])), 422, "invalid_submission");
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "  Feedback complete  ", [])));
  assert.equal(created.submission.note, "Feedback complete", "Notes normalize at the boundary");
  assert.deepEqual(created.submission.files, []);
  assert.equal(created.submission.agreementVersion, 1);
  const confirmed = await payload(await call("request.complete", recipient.token, completeInput(request.id, created.requestVersion)));
  assert.equal(confirmed.awaitingOwnerConfirmation, true);
  const done = await payload(await call("request.complete", sender.token, completeInput(request.id, confirmed.requestVersion)));
  assert.equal(done.request.status, "completed");
});

hostedCase("barter agreements require reciprocal deliverables and files on submission", async () => {
  const { recipient, request } = await openRequest("barter");
  const wrongMode = await call("agreement.sign", recipient.token, signInput(request.id, request.version, paidTerms()));
  await expectError(wrongMode, 422, "invalid_submission", "paid terms cannot sign a barter brief");
  const wrongModeAgain = await call("agreement.sign", recipient.token, signInput(request.id, request.version, skillTerms()));
  await expectError(wrongModeAgain, 422, "invalid_submission");
  const signed = await signedCollaboration("barter");
  assert.equal(signed.agreement.status, "signed");
  await expectError(await call("submission.create", signed.recipient.token, submissionCreateInput(signed.request.id, "No file attached", [])), 422, "invalid_submission", "barter submissions require deliverables");
  const file = await uploadDeliverable(signed.recipient, signed.request.id, { mimeType: "video/mp4", filename: "clip.mp4" });
  const created = await payload(await call("submission.create", signed.recipient.token, submissionCreateInput(signed.request.id, "Cover song delivered", [file])));
  assert.equal(created.submission.files.length, 1);
  assert.equal(created.submission.files[0].mimeType, "video/mp4");
});

hostedCase("submissions are provider-only, require an active signed agreement, and advance the request", async () => {
  const context = await signedCollaboration("paid");
  const { sender, recipient, request } = context;
  await expectError(await call("submission.create", sender.token, submissionCreateInput(request.id, "Owner cannot submit", [])), 403, "forbidden");
  const pendingRequest = await openRequest("paid");
  await expectError(await call("submission.create", pendingRequest.recipient.token, submissionCreateInput(pendingRequest.request.id, "Too early", [])), 409, "active_agreement_required");
  await expectError(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Paid needs files", [])), 422, "invalid_submission", "paid submissions require at least one file");
  const file = await uploadDeliverable(recipient, request.id);
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Scene delivered", [file])));
  assert.equal(created.submission.version, 1);
  assert.equal(created.submission.requestId, request.id);
  const submitted = await (await get(`request.get&request_id=${request.id}`, sender.token)).json();
  assert.equal(submitted.request.status, "submitted");
  assert.equal(submitted.request.version, created.requestVersion);
  // A second create for the same request is refused; the work must be replaced.
  const again = await uploadDeliverable(recipient, request.id, { filename: "again.png" });
  await expectError(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Second attempt", [again])), 409, "invalid_transition");
  // Grants bind provider, request, purpose, MIME, size exactly.
  const [grant] = linkedQuery(`select purpose, request_id, mime_type, size_bytes, attached_at is not null as attached from public.media_upload_grants where path = '${file.storagePath.replaceAll("'", "''")}'`);
  assert.equal(grant.purpose, "deliverable");
  assert.equal(grant.request_id, request.id);
  assert.equal(grant.mime_type, "image/png");
  assert.equal(Number(grant.size_bytes), onePixelPng.length, "The grant records the declared byte size");
  assert.equal(grant.attached, true);
});

hostedCase("deliverable uploads are provider-only for active or replaceable requests", async () => {
  const { sender, recipient, request } = await openRequest("paid");
  const outsider = await user();
  const moderator = await user({ role: "moderator" });
  const uploadBody = { bucket: "deliverables-private", requestId: request.id, filename: "scene.png", mimeType: "image/png", sizeBytes: onePixelPng.length };
  await expectError(await call("media.signUpload", outsider.token, uploadBody), 403, "forbidden");
  await expectError(await call("media.signUpload", moderator.token, uploadBody), 403, "forbidden");
  await expectError(await call("media.signUpload", sender.token, uploadBody), 403, "forbidden");
  await expectError(await call("media.signUpload", recipient.token, uploadBody), 403, "forbidden", "pending signatures cannot upload");
  await expectError(await call("media.signUpload", recipient.token, { ...uploadBody, requestId: syntheticUuid }), 404, "request_not_found");
  await expectError(await call("media.signUpload", recipient.token, { ...uploadBody, requestId: "nope" }), 422, "validation_failed");
  await expectError(await call("media.signUpload", recipient.token, { ...uploadBody, extra: 1 }), 422, "validation_failed", "portfolio-style bodies stay strict");
  await expectError(await call("media.signUpload", recipient.token, { bucket: "portfolio-private", requestId: request.id, filename: "x.png", mimeType: "image/png", sizeBytes: 10 }), 422, "validation_failed", "deliverable-only requestId is bucket-discriminated");
  const signed = await signedCollaboration("paid");
  // Deliverable limits need an eligible provider, so they run after the signatures:
  // PNG 10 MiB, PDF 50 MiB, MP4 100 MiB.
  const signedBody = { ...uploadBody, requestId: signed.request.id };
  await expectError(await call("media.signUpload", signed.recipient.token, { ...signedBody, sizeBytes: 10485761 }), 422, "file_too_large");
  await expectError(await call("media.signUpload", signed.recipient.token, { ...signedBody, mimeType: "application/pdf", sizeBytes: 52428801 }), 422, "file_too_large");
  await expectError(await call("media.signUpload", signed.recipient.token, { ...signedBody, mimeType: "image/gif" }), 422, "unsupported_media");
  await expectError(await call("media.signUpload", signed.sender.token, signedBody), 403, "forbidden");
  const pdfTicket = await call("media.signUpload", signed.recipient.token, { ...uploadBody, requestId: signed.request.id, mimeType: "application/pdf", sizeBytes: 52428800 });
  assert.equal(pdfTicket.status, 200, await pdfTicket.clone().text());
  // Full lifecycle: uploads stay allowed through submission and replacement, then stop at completion.
  const deliverable = await uploadDeliverable(signed.recipient, signed.request.id);
  const createdBody = await payload(await call("submission.create", signed.recipient.token, submissionCreateInput(signed.request.id, "Done", [deliverable])));
  const replacementUpload = await call("media.signUpload", signed.recipient.token, { ...uploadBody, requestId: signed.request.id, filename: "v2.png" });
  assert.equal(replacementUpload.status, 200, await replacementUpload.clone().text());
  const confirmedBody = await payload(await call("request.complete", signed.recipient.token, completeInput(signed.request.id, createdBody.requestVersion)));
  await payload(await call("request.complete", signed.sender.token, completeInput(signed.request.id, confirmedBody.requestVersion)));
  await expectError(await call("media.signUpload", signed.recipient.token, { ...uploadBody, requestId: signed.request.id }), 403, "forbidden", "completed requests cannot upload");
  const declined = await sentRequest("paid");
  const declinedResponse = await call("request.transition", declined.recipient.token, { requestId: declined.request.id, action: "decline", expectedVersion: declined.request.version });
  assert.equal(declinedResponse.status, 200, await declinedResponse.clone().text());
  assert.equal((await payload(declinedResponse)).request.status, "declined");
  await expectError(await call("media.signUpload", declined.recipient.token, { ...uploadBody, requestId: declined.request.id }), 403, "forbidden", "declined requests cannot upload");
});

hostedCase("attachment verifies real Storage metadata and rejects unsafe declarations", async () => {
  const { recipient, request } = await signedCollaboration("paid");
  const provider = recipient;
  const granted = await call("media.signUpload", provider.token, { bucket: "deliverables-private", requestId: request.id, filename: "png.png", mimeType: "image/png", sizeBytes: onePixelPng.length });
  assert.equal(granted.status, 200, await granted.clone().text());
  const ticket = await payload(granted);
  trackStorageObject("deliverables-private", ticket.path);
  // Declared MIME and size must match the real stored object metadata.
  await expectError(await call("submission.create", provider.token, submissionCreateInput(request.id, "Wrong mime", [{ storagePath: ticket.path, filename: "x.png", mimeType: "image/jpeg", sizeBytes: onePixelPng.length }])), 403, "media_not_authorized");
  await expectError(await call("submission.create", provider.token, submissionCreateInput(request.id, "Wrong size", [{ storagePath: ticket.path, filename: "x.png", mimeType: "image/png", sizeBytes: onePixelPng.length + 1 }])), 403, "media_not_authorized");
  const tampered = Buffer.concat([onePixelPng, Buffer.from("extra-bytes")]);
  assert.equal((await fetch(ticket.signedUrl, { method: "PUT", headers: { "Content-Type": "image/png", "x-upsert": "false" }, body: tampered })).ok, true, "Storage accepts the bytes; attachment must detect the mismatch");
  await expectError(await call("submission.create", provider.token, submissionCreateInput(request.id, "Mismatched bytes", [{ storagePath: ticket.path, filename: "x.png", mimeType: "image/png", sizeBytes: onePixelPng.length }])), 409, "media_missing");
  // Never-granted paths and grant-but-no-object paths are refused.
  await expectError(await call("submission.create", provider.token, submissionCreateInput(request.id, "Ghost path", [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "x.png", mimeType: "image/png", sizeBytes: onePixelPng.length }])), 409, "media_missing");
  const declared = await uploadDeliverable(provider, request.id, { filename: "ok.png" });
  const created = await payload(await call("submission.create", provider.token, submissionCreateInput(request.id, "Verified attachment", [declared])));
  assert.equal(created.submission.files[0].sizeBytes, onePixelPng.length);
  // Reusing an attached grant for the replacement is refused.
  await expectError(await call("submission.replace", provider.token, submissionReplaceInput(request.id, created.submission.id, created.requestVersion, "Reuse", [declared])), 403, "media_not_authorized");
  // Attached objects are immutable at the Storage layer: no size column, metadata guard active.
  const mutation = await linkedQueryAsync(`update storage.objects set metadata = metadata || jsonb_build_object('tampered', true) where bucket_id = 'deliverables-private' and name = '${declared.storagePath.replaceAll("'", "''")}'`);
  assert.notEqual(mutation.status, 0, "Attached deliverables must reject metadata mutation");
  assert.match(`${mutation.stderr}${mutation.stdout}`, /media_immutable/);
  const [shape] = linkedQuery(`select count(*)::int as size_columns from information_schema.columns where table_schema = 'storage' and table_name = 'objects' and column_name = 'size'`);
  assert.equal(shape.size_columns, 0, "The hosted Storage schema must stay free of invented size columns");
});

hostedCase("cross-request files can never be attached", async () => {
  const first = await signedCollaboration("paid");
  const second = await signedCollaboration("paid");
  const foreign = await uploadDeliverable(first.recipient, first.request.id);
  await expectError(await call("submission.create", second.recipient.token, submissionCreateInput(second.request.id, "Stolen path", [foreign])), 403, "media_not_authorized");
  // Even with knowledge of the path, the other provider has no grant at all.
  await expectError(await call("submission.create", second.sender.token, submissionCreateInput(second.request.id, "Owner steal", [foreign])), 403, "forbidden");
});

hostedCase("submission replacement enforces latest-only, versions, matching agreements, and the revision limit", async () => {
  const { recipient, request } = await signedCollaboration("paid");
  const file = await uploadDeliverable(recipient, request.id);
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "First delivery", [file])));
  const stale = await call("submission.replace", recipient.token, submissionReplaceInput(request.id, created.submission.id, 1, "Stale", []));
  await expectError(stale, 409, "version_conflict");
  const wrongId = await call("submission.replace", recipient.token, submissionReplaceInput(request.id, syntheticUuid, created.requestVersion, "Ghost", []));
  await expectError(wrongId, 409, "invalid_transition");
  // Both grants are minted while version 1 is current, so the later attempts test
  // the RPC rule independently of the upload-grant mirror.
  const replacement = await uploadDeliverable(recipient, request.id, { filename: "v2.png" });
  const spare = await uploadDeliverable(recipient, request.id, { filename: "v2-spare.png" });
  const replaced = await payload(await call("submission.replace", recipient.token, submissionReplaceInput(request.id, created.submission.id, created.requestVersion, "Revised scene", [replacement])));
  assert.equal(replaced.submission.version, 2);
  assert.equal(replaced.submission.replacesSubmissionId, created.submission.id);
  assert.equal(replaced.submission.files[0].storagePath, replacement.storagePath);
  const stillSubmitted = await (await get(`request.get&request_id=${request.id}`, recipient.token)).json();
  assert.equal(stillSubmitted.request.status, "submitted", "Replacement keeps the submitted state");
  // Replacing the now-replaced submission is refused.
  await expectError(await call("submission.replace", recipient.token, submissionReplaceInput(request.id, created.submission.id, replaced.requestVersion, "Old again", [spare])), 409, "invalid_transition");
  // revisionLimit 1 allows versions 1..2: the third creation must fail.
  await expectError(await call("submission.replace", recipient.token, submissionReplaceInput(request.id, replaced.submission.id, replaced.requestVersion, "Over the limit", [spare])), 422, "revision_limit");
  // The grant mirror refuses a further upload before any storage ticket is issued.
  await expectError(await call("media.signUpload", recipient.token, { bucket: "deliverables-private", requestId: request.id, filename: "v3.png", mimeType: "image/png", sizeBytes: onePixelPng.length }), 422, "revision_limit", "no upload grant beyond the revision limit");
});

hostedCase("amended agreements cut off replacements made under superseded versions", async () => {
  const { sender, recipient, request, terms } = await signedCollaboration("paid");
  const file = await uploadDeliverable(recipient, request.id);
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Delivery under v1", [file])));
  // submitted cannot be amended; dispute it, resolve, and the chain stays under v1.
  await expectError(await call("agreement.amend", sender.token, signInput(request.id, created.requestVersion, paidTerms({ revisionLimit: 0 }))), 409, "invalid_transition", "submitted work cannot be amended");
  const dispute = await payload(await call("request.transition", sender.token, { requestId: request.id, action: "open_dispute", expectedVersion: created.requestVersion }));
  await expectError(await call("submission.replace", recipient.token, submissionReplaceInput(request.id, created.submission.id, dispute.request.version, "While disputed", [])), 409, "invalid_transition");
});

hostedCase("submission lists are deterministic and deliverable downloads are participant-only", async () => {
  const context = await signedCollaboration("paid");
  const { sender, recipient, request } = context;
  const outsider = await user();
  const moderator = await user({ role: "moderator" });
  const first = await uploadDeliverable(recipient, request.id, { filename: "one.png" });
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "First", [first])));
  const second = await uploadDeliverable(recipient, request.id, { filename: "two.png" });
  const replaced = await payload(await call("submission.replace", recipient.token, submissionReplaceInput(request.id, created.submission.id, created.requestVersion, "Second", [second])));
  const list = await (await get(`submission.list&request_id=${request.id}`, sender.token)).json();
  assert.deepEqual(list.submissions.map((entry) => entry.version), [2, 1], "Listed newest first with deterministic order");
  assert.deepEqual(list.submissions[1].replacedAt !== null, true, "Replaced submissions expose the replaced marker");
  assert.equal(list.submissions[0].files[0].storagePath, second.storagePath);
  for (const actor of [sender, recipient]) {
    const download = await call("media.signDownload", actor.token, { bucket: "deliverables-private", path: second.storagePath });
    assert.equal(download.status, 200, await download.clone().text());
    const signed = await payload(download);
    assert.ok(signed.url.includes("token="), "Five-minute signed URL issued");
    assert.equal(signed.expiresIn, 300);
    assert.equal(signed.mimeType, "image/png");
    assert.equal(signed.mediaKind, "image");
  }
  await expectError(await call("media.signDownload", outsider.token, { bucket: "deliverables-private", path: second.storagePath }), 404, "media_not_found");
  await expectError(await call("media.signDownload", moderator.token, { bucket: "deliverables-private", path: second.storagePath }), 404, "media_not_found", "Task 10 grants moderators no deliverable access");
  await expectError(await call("media.signDownload", sender.token, { bucket: "deliverables-private", path: `${randomUUID()}/${randomUUID()}.png` }), 404, "media_not_found");
});

hostedCase("request completion is provider-first, two-sided, and closes the collaboration", async () => {
  const { sender, recipient, request } = await signedCollaboration("paid");
  await expectError(await call("request.complete", sender.token, completeInput(request.id, request.version)), 409, "invalid_transition", "no submission yet");
  const file = await uploadDeliverable(recipient, request.id);
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Done", [file])));
  await expectError(await call("request.complete", sender.token, completeInput(request.id, created.requestVersion)), 409, "invalid_transition", "the owner cannot self-complete");
  const confirmed = await payload(await call("request.complete", recipient.token, completeInput(request.id, created.requestVersion)));
  assert.equal(confirmed.awaitingOwnerConfirmation, true);
  assert.equal(confirmed.request.status, "submitted");
  assert.equal(confirmed.request.completionConfirmedBy, recipient.id);
  assert.equal(confirmed.request.version, confirmed.requestVersion);
  await expectError(await call("request.complete", recipient.token, completeInput(request.id, confirmed.requestVersion)), 409, "invalid_transition", "the provider confirms once");
  const done = await payload(await call("request.complete", sender.token, completeInput(request.id, confirmed.requestVersion)));
  assert.equal(done.request.status, "completed");
  assert.equal(done.request.completionConfirmedBy, null, "Completion clears the confirmer");
  assert.notEqual(done.awaitingOwnerConfirmation, true);
  await expectError(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Too late", [])), 409, "active_agreement_required");
  await expectError(await call("agreement.amend", sender.token, signInput(request.id, done.requestVersion, paidTerms({ revisionLimit: 0 }))), 409, "invalid_transition");
  await expectError(await call("request.complete", sender.token, completeInput(request.id, done.requestVersion)), 409, "invalid_transition");
  // Scoped by name, not just by request id: before 0012 a requestId carried exactly one analytics event, so
  // the unfiltered first row was always the completion. After Task 13 the same request also carries
  // request_sent, request_responded, agreement_signed and submission_created, and `const [analytics] =`
  // would bind to whichever row the planner returned first — the three assertions below could then fail on
  // a correct database. The per-family counts are owned by tests/marketplace-metrics.test.mjs.
  const [analytics] = linkedQuery(`select name, actor_id is null as anonymous, (select array_agg(key order by key) from jsonb_object_keys(properties) key) as keys from public.analytics_events where (properties->>'requestId') = '${request.id}' and name = 'collaboration_completed'`);
  assert.equal(analytics.name, "collaboration_completed");
  assert.equal(analytics.anonymous, true, "Completion analytics carry no actor identity");
  assert.deepEqual(analytics.keys, ["requestId"], "Completion analytics carry only the request id");
});

hostedCase("replacements clear pending confirmations but later confirmations still close the work", async () => {
  const { sender, recipient, request } = await signedCollaboration("paid");
  const first = await uploadDeliverable(recipient, request.id, { filename: "one.png" });
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "First", [first])));
  const confirmed = await payload(await call("request.complete", recipient.token, completeInput(request.id, created.requestVersion)));
  assert.equal(confirmed.request.completionConfirmedBy, recipient.id);
  const second = await uploadDeliverable(recipient, request.id, { filename: "two.png" });
  const replaced = await payload(await call("submission.replace", recipient.token, submissionReplaceInput(request.id, created.submission.id, confirmed.requestVersion, "Second", [second])));
  assert.equal(replaced.requestVersion, confirmed.requestVersion + 1);
  const current = await (await get(`request.get&request_id=${request.id}`, recipient.token)).json();
  assert.equal(current.request.completionConfirmedBy, null, "A replacement clears the pending confirmation");
  await expectError(await call("request.complete", sender.token, completeInput(request.id, replaced.requestVersion)), 409, "invalid_transition", "the provider must confirm again");
  const reconfirmed = await payload(await call("request.complete", recipient.token, completeInput(request.id, replaced.requestVersion)));
  const done = await payload(await call("request.complete", sender.token, completeInput(request.id, reconfirmed.requestVersion)));
  assert.equal(done.request.status, "completed");
});

hostedCase("idempotent replays only succeed while the recorded effect is still valid", async () => {
  const { sender, recipient, request } = await openRequest("paid");
  const terms = paidTerms();
  const key = randomUUID();
  const first = await payload(await call("agreement.sign", sender.token, signInput(request.id, request.version, terms), key));
  const replay = await call("agreement.sign", sender.token, signInput(request.id, request.version, terms), key);
  assert.equal(replay.status, 200, "Replays succeed while the draft still awaits the other signature");
  assert.deepEqual(await replay.json(), first, "Replay returns the cached body");
  await expectError(await call("agreement.sign", sender.token, signInput(request.id, request.version, paidTerms({ revisionLimit: 0 })), key), 409, "idempotency_conflict");
  const second = await payload(await call("agreement.sign", recipient.token, signInput(request.id, first.requestVersion, terms)));
  const superseded = await call("agreement.sign", sender.token, signInput(request.id, request.version, terms), key);
  await expectError(superseded, 409, "version_conflict", "the counter-signature supersedes the cached draft response");
  // Submission replay dies once the submission is replaced.
  const file = await uploadDeliverable(recipient, request.id);
  const createKey = randomUUID();
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Original", [file]), createKey));
  const replayed = await call("submission.create", recipient.token, submissionCreateInput(request.id, "Original", [file]), createKey);
  assert.equal(replayed.status, 201, await replayed.clone().text());
  assert.deepEqual(await replayed.json(), created);
  const secondFile = await uploadDeliverable(recipient, request.id, { filename: "later.png" });
  const replaced = await payload(await call("submission.replace", recipient.token, submissionReplaceInput(request.id, created.submission.id, created.requestVersion, "Replacement", [secondFile])));
  await expectError(await call("submission.create", recipient.token, submissionCreateInput(request.id, "Original", [file]), createKey), 409, "version_conflict", "a replaced submission voids the cached creation");
  // Completion confirmations void once the collaboration is completed.
  const confirmed = await payload(await call("request.complete", recipient.token, completeInput(request.id, replaced.requestVersion)));
  const done = await payload(await call("request.complete", sender.token, completeInput(request.id, confirmed.requestVersion)));
  assert.equal(done.request.status, "completed");
  const confirmKey = randomUUID();
  const other = await signedCollaboration("paid");
  const otherFile = await uploadDeliverable(other.recipient, other.request.id);
  const otherCreated = await payload(await call("submission.create", other.recipient.token, submissionCreateInput(other.request.id, "Awaiting", [otherFile])));
  const providerConfirm = await call("request.complete", other.recipient.token, completeInput(other.request.id, otherCreated.requestVersion), confirmKey);
  assert.equal(providerConfirm.status, 200, await providerConfirm.clone().text());
  const cachedConfirm = await call("request.complete", other.recipient.token, completeInput(other.request.id, otherCreated.requestVersion), confirmKey);
  assert.equal(cachedConfirm.status, 200, await cachedConfirm.clone().text());
  const cachedBody = await payload(cachedConfirm);
  assert.deepEqual(cachedBody, await payload(providerConfirm.clone()), "Replay returns the cached confirmation body");
  const otherDone = await payload(await call("request.complete", other.sender.token, completeInput(other.request.id, cachedBody.requestVersion)));
  assert.equal(otherDone.request.status, "completed");
  const staleReplay = await call("request.complete", other.recipient.token, completeInput(other.request.id, otherCreated.requestVersion), confirmKey);
  await expectError(staleReplay, 409, "version_conflict", "completion voids the cached provider confirmation");
});

hostedCase("suspended actors never receive cached mutation success", async () => {
  const { sender, request } = await openRequest("paid");
  const terms = paidTerms();
  const key = randomUUID();
  const signed = await call("agreement.sign", sender.token, signInput(request.id, request.version, terms), key);
  assert.equal(signed.status, 200, await signed.clone().text());
  await db.from("marketplace_users").update({ suspended_at: new Date().toISOString() }).eq("id", sender.id);
  await expectError(await call("agreement.sign", sender.token, signInput(request.id, request.version, terms), key), 403, "account_suspended");
});

hostedCase("direct RPC rejects malformed payloads before any state or idempotency change", async () => {
  const { sender, recipient, request } = await openRequest("paid");
  const actor = sender.id;
  // request.create and the accept transition legitimately recorded keys above.
  const [baseline] = linkedQuery(`select count(*)::int as idempotency from public.idempotency_keys where actor_id in ('${actor}','${recipient.id}')`);
  const badSigns = [
    { requestId: request.id, expectedVersion: request.version, terms: paidTerms(), extra: 1 },
    { requestId: request.id, terms: paidTerms() },
    { requestId: syntheticUuid.slice(0, 8), expectedVersion: 1, terms: paidTerms() },
    { requestId: request.id, expectedVersion: 0, terms: paidTerms() },
    { requestId: request.id, expectedVersion: 1.5, terms: paidTerms() },
    { requestId: request.id, expectedVersion: "3", terms: paidTerms() },
    { requestId: request.id, expectedVersion: 3, terms: "not-an-object" },
    { requestId: request.id, expectedVersion: 3, terms: { ...paidTerms(), extra: 1 } },
    { requestId: request.id, expectedVersion: 3, terms: { ...paidTerms(), paid: undefined, barter: undefined, skillExchange: undefined } },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ deadlines: ["2020-01-01T00:00:00.000Z"] }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ deadlines: ["2099-02-30T18:30:00.000Z"] }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ deadlines: [12345] }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ deadlines: Array.from({ length: 21 }, () => futureDeadline()) }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ deliverables: Array(21).fill("same but too many unique") }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ deliverables: ["dup", " dup"] }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ deliverables: "not-an-array" }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ deliverables: [{ nested: true }] }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ revisionLimit: 21 }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ revisionLimit: null }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ usageRights: "   " }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ attribution: "" }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ paid: { ...paidTerms().paid, amount: "10000" } }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ paid: { ...paidTerms().paid, amount: 10000000000 } }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ paid: { ...paidTerms().paid, amount: 1.234 } }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ paid: { ...paidTerms().paid, settlementIsExternal: "true" } }) },
    { requestId: request.id, expectedVersion: 3, terms: paidTerms({ paid: { ...paidTerms().paid, milestones: ["dup", " dup"] } }) },
    { requestId: request.id, expectedVersion: 3, terms: { ...paidTerms(), barter: barterTerms().barter } },
    { requestId: request.id, expectedVersion: 3, terms: { ...skillTerms(), skillExchange: { ...skillTerms().skillExchange, noProductionDeliverable: "true" } } },
  ];
  for (const body of badSigns) {
    const result = await directRpc("marketplace_agreement_sign", actor, body);
    assert.match(result.error?.message ?? "", /^invalid_submission:/, `Expected invalid_submission for ${JSON.stringify(body)}`);
  }
  const badSubmissions = [
    { requestId: request.id, notes: "ok", files: { not: "an array" } },
    { requestId: request.id, notes: " ", files: [] },
    { requestId: request.id, notes: "x".repeat(4001), files: [] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}/../escape.png`, filename: "x.png", mimeType: "image/png", sizeBytes: 68 }] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}\\x.png`, filename: "x.png", mimeType: "image/png", sizeBytes: 68 }] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "bad/name.png", mimeType: "image/png", sizeBytes: 68 }] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "bad:name.png", mimeType: "image/png", sizeBytes: 68 }] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "", mimeType: "image/png", sizeBytes: 68 }] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "x.png", mimeType: "application/x-msdownload", sizeBytes: 68 }] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "x.png", mimeType: "image/png", sizeBytes: 0 }] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "x.png", mimeType: "image/png", sizeBytes: -3 }] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "x.png", mimeType: "image/png", sizeBytes: 104857601 }] },
    { requestId: request.id, notes: "ok", files: [{ storagePath: `${randomUUID()}/${randomUUID()}.png`, filename: "x.png", mimeType: "image/png", sizeBytes: 68, extra: 1 }] },
    { requestId: request.id, notes: "ok", files: Array.from({ length: 21 }, (_, i) => ({ storagePath: `p${i}/f.png`, filename: "x.png", mimeType: "image/png", sizeBytes: 68 })) },
    { requestId: request.id, notes: "ok", files: [{ storagePath: "same/f.png", filename: "a.png", mimeType: "image/png", sizeBytes: 68 }, { storagePath: "same/f.png", filename: "b.png", mimeType: "image/png", sizeBytes: 68 }] },
  ];
  for (const body of badSubmissions) {
    await expectError2(await directRpc("marketplace_submission_create", recipient.id, body));
    await expectError2(await directRpc("marketplace_submission_replace", recipient.id, { ...body, submissionId: randomUUID(), expectedVersion: 1 }));
  }
  async function expectError2(result) {
    assert.match(result.error?.message ?? "", /^invalid_submission:/, `Expected invalid_submission for ${JSON.stringify(result)}`);
  }
  await expectError2(await directRpc("marketplace_request_complete", actor, { requestId: request.id, expectedVersion: 1, extra: 1 }));
  await expectError2(await directRpc("marketplace_request_complete", actor, { requestId: request.id }));
  await expectError2(await directRpc("marketplace_request_complete", actor, { requestId: request.id, expectedVersion: "1" }));
  // Control-plane rules: route mismatch, short key, bad hash, bad correlation.
  const body = { requestId: request.id, expectedVersion: request.version, terms: paidTerms() };
  const args = rpcArgs(actor, "marketplace_agreement_sign", body);
  for (const [column, value] of [["p_route", "marketplace_agreement_amend"], ["p_key", "short"], ["p_request_hash", "nope"], ["p_correlation_id", "nope"], ["p_actor", null]]) {
    const result = await db.rpc("marketplace_agreement_sign", { ...args, [column]: value });
    assert.match(result.error?.message ?? "", /^invalid_submission:/, `Expected invalid_submission for bad ${column}`);
  }
  // Rejected payloads may not persist agreements, submissions, or further idempotency keys.
  const [state] = linkedQuery(`
    select
      (select count(*)::int from public.agreements where request_id = '${request.id}') as agreements,
      (select count(*)::int from public.submissions where request_id = '${request.id}') as submissions,
      (select count(*)::int from public.idempotency_keys where actor_id in ('${actor}','${recipient.id}')) as idempotency;
  `);
  assert.deepEqual(state, { agreements: 0, submissions: 0, idempotency: baseline.idempotency }, "Failed validations leave no residue");
  const [requestRow] = linkedQuery(`select version, status from public.requests where id = '${request.id}'`);
  assert.deepEqual(requestRow, { version: 2, status: "agreement_pending" }, "Rejected mutations never touch the request");
});

hostedCase("direct authenticated data API access to Task 10 tables fails with 42501", async () => {
  const participant = await user();
  const moderator = await user({ role: "moderator" });
  for (const token of [participant.token, moderator.token]) {
    const client = authenticatedDb(token);
    for (const table of ["agreements", "submissions", "submission_files"]) {
      const selection = await client.from(table).select("*");
      assert.equal(selection.error?.code, "42501", `Reading ${table} must be denied`);
      const insertion = await client.from(table).insert({});
      assert.equal(insertion.error?.code, "42501", `Writing ${table} must be denied`);
      const update = await client.from(table).update({ created_at: new Date().toISOString() }).eq("id", syntheticUuid);
      assert.equal(update.error?.code, "42501", `Updating ${table} must be denied`);
      const removal = await client.from(table).delete().eq("id", syntheticUuid);
      assert.equal(removal.error?.code, "42501", `Deleting ${table} must be denied`);
    }
  }
});

hostedCase("live schema, integrity, and privilege state matches the Task 10 contract", async () => {
  const [enumRow] = linkedQuery(`select array_to_json(array_agg(e.enumlabel order by e.enumsortorder)) as labels from pg_type t join pg_enum e on e.enumtypid = t.oid where t.typname = 'agreement_status'`);
  assert.deepEqual(enumRow.labels, ["draft", "signed", "superseded"]);
  const [tables] = linkedQuery(`
    select
      (select count(*)::int from pg_class where relname in ('agreements','submissions','submission_files') and relrowsecurity) as rls_tables,
      (select count(*)::int from pg_policies where tablename in ('agreements','submissions','submission_files')) as policies,
      (select count(*)::int from pg_class c
        join lateral aclexplode(c.relacl) a on true
        where c.relname in ('agreements','submissions','submission_files')
          and (a.grantee = 0 or a.grantee::regrole::text in ('anon','authenticated'))) as leaked_acls;
  `);
  assert.equal(tables.rls_tables, 3, "All three tables enforce row level security");
  assert.equal(tables.policies, 0, "No client policies exist");
  assert.equal(tables.leaked_acls, 0, "No anon/authenticated grants leaked onto the tables");
  const functions = linkedQuery(`
    select p.proname, p.prosecdef, coalesce(array_to_string(p.proconfig, ','), '') as config,
      has_function_privilege('anon', p.oid::regprocedure, 'execute') as anon_execute,
      has_function_privilege('authenticated', p.oid::regprocedure, 'execute') as auth_execute,
      has_function_privilege('service_role', p.oid::regprocedure, 'execute') as service_execute
    from pg_proc p where p.proname in ('marketplace_agreement_sign','marketplace_agreement_amend','marketplace_submission_create',
      'marketplace_submission_replace','marketplace_request_complete','marketplace_attach_submission_files',
      'marketplace_validate_agreement_terms','marketplace_validate_agreement_payload','marketplace_validate_submission_payload',
      'marketplace_validate_completion_payload','marketplace_normalize_agreement_terms')
    order by p.proname;
  `);
  assert.equal(functions.length, 11, "Every Task 10 function exists exactly once");
  for (const entry of functions) {
    assert.equal(entry.prosecdef, true, `${entry.proname} must be SECURITY DEFINER`);
    assert.match(entry.config, /search_path=/, `${entry.proname} must pin an empty search_path`);
    assert.equal(entry.anon_execute, false, `${entry.proname} must not be executable by anon`);
    assert.equal(entry.auth_execute, false, `${entry.proname} must not be executable by authenticated`);
    assert.equal(entry.service_execute, true, `${entry.proname} must be executable by service_role`);
  }
  // Integrity: service writes cannot cross requests, versions, or uniqueness.
  const { sender, recipient, request } = await openRequest("paid");
  const other = await openRequest("paid");
  const terms = paidTerms();
  const first = await payload(await call("agreement.sign", sender.token, signInput(request.id, request.version, terms)));
  await call("agreement.sign", recipient.token, signInput(request.id, first.requestVersion, terms));
  const otherRecipient = other.recipient;
  const otherFirst = await payload(await call("agreement.sign", other.sender.token, signInput(other.request.id, other.request.version, terms)));
  await call("agreement.sign", otherRecipient.token, signInput(other.request.id, otherFirst.requestVersion, terms));
  const [agreementRow] = linkedQuery(`select id, version from public.agreements where request_id = '${request.id}'`);
  const integrityCases = [
    `insert into public.agreements (request_id, version, terms) values ('${request.id}', 1, '{}')`,
    `insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by) values ('${request.id}', '${agreementRow.id}', 2, 1, 'cross', '${recipient.id}')`,
    `insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by) values ('${other.request.id}', '${agreementRow.id}', 1, 1, 'cross', '${otherRecipient.id}')`,
    `insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by) values ('${request.id}', '${agreementRow.id}', ${agreementRow.version}, 0, 'zero version', '${recipient.id}')`,
    `insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by) values ('${request.id}', '${agreementRow.id}', ${agreementRow.version}, 1, '   ', '${recipient.id}')`,
    `insert into public.submissions (request_id, agreement_id, agreement_version, version, note, created_by) select '${request.id}', '${agreementRow.id}', ${agreementRow.version}, n.n, 'dup ' || n.n, '${recipient.id}' from generate_series(1, 2) as n (n)`,
    `insert into public.submission_files (submission_id, storage_path, filename, mime_type, size_bytes) values ('${syntheticUuid}', 'shared/path.png', 'x.png', 'image/png', 1)`,
    `update public.agreements set request_id = '${other.request.id}' where id = '${agreementRow.id}'`,
  ];
  for (const statement of integrityCases) {
    const attempt = await linkedQueryAsync(`${statement};`);
    assert.notEqual(attempt.status, 0, `Integrity must reject: ${statement}`);
  }
  const [survivors] = linkedQuery(`
    select
      (select count(*)::int from public.submissions where request_id in ('${request.id}','${other.request.id}')) as submissions,
      (select count(*)::int from public.submission_files where storage_path = 'shared/path.png') as files,
      (select count(*)::int from public.agreements where request_id = '${request.id}') as agreements,
      (select count(*)::int from public.requests where id = '${request.id}' and status = 'active') as active;
  `);
  assert.deepEqual(survivors, { submissions: 0, files: 0, agreements: 1, active: 1 }, "Rejected service writes inserted nothing");
});

hostedCase("notifications, jobs, and audit stay generic, deduped, and request-scoped", async () => {
  const task10Types = ["agreement_pending_signature", "agreement_signed", "submission_received", "submission_updated", "agreement_amended", "completion_requested", "collaboration_completed"];
  const typeList = task10Types.map((type) => `'${type}'`).join(",");
  const { sender, recipient, request, terms } = await signedCollaboration("paid");
  const file = await uploadDeliverable(recipient, request.id, { filename: "secret-name.png" });
  const created = await payload(await call("submission.create", recipient.token, submissionCreateInput(request.id, "CONFIDENTIAL-NOTES-XYZ", [file])));
  const confirmed = await payload(await call("request.complete", recipient.token, completeInput(request.id, created.requestVersion)));
  await call("request.complete", sender.token, completeInput(request.id, confirmed.requestVersion));
  const [rows] = linkedQuery(`
    select
      (select count(*)::int from public.notifications where user_id in ('${sender.id}','${recipient.id}')
        and (title || body || type || link) ~ 'CONFIDENTIAL-NOTES-XYZ|secret-name|Bank transfer|60-second|Reel|Rough cut') as leaked,
      (select count(*)::int from public.notifications where user_id in ('${sender.id}','${recipient.id}') and type in (${typeList})) as task10_total,
      (select count(*)::int from public.notifications where user_id in ('${sender.id}','${recipient.id}') and type in (${typeList}) and link <> '/talent/requests/${request.id}') as bad_links,
      (select count(*)::int from public.notifications where user_id in ('${sender.id}','${recipient.id}') and dedupe_key in (
        select dedupe_key from public.notifications where user_id in ('${sender.id}','${recipient.id}') group by dedupe_key having count(*) > 1)) as dupes,
      (select count(*)::int from public.jobs where (payload->>'userId') in ('${sender.id}','${recipient.id}') and payload ? 'notes') as job_bodies,
      (select count(*)::int from public.jobs where (payload->>'userId') in ('${sender.id}','${recipient.id}')
        and coalesce((select bool_or(k.key not in ('userId','type','title','body','link')) from jsonb_object_keys(payload) as k(key)), false)) as bad_jobs,
      (select count(distinct action)::int from public.audit_events where actor_id in ('${sender.id}','${recipient.id}')
        and action in ('agreement.sign','agreement.amend','submission.create','submission.replace','request.completion_confirmed','request.completed')) as actions;
  `);
  assert.deepEqual(rows, { leaked: 0, task10_total: 5, bad_links: 0, dupes: 0, job_bodies: 0, bad_jobs: 0, actions: 4 },
    `Unexpected collaboration trail: ${JSON.stringify(rows)}`);
  const notifications = linkedQuery(`select distinct type from public.notifications where user_id in ('${sender.id}','${recipient.id}') and type in (${typeList})`);
  assert.deepEqual(notifications.map((entry) => entry.type).sort(),
    ["agreement_pending_signature", "agreement_signed", "collaboration_completed", "completion_requested", "submission_received"],
    "Every Task 10 step notifies exactly once with a generic payload");
});

// The limiter buckets on a tumbling window (window_start = now - now % 60s), so a
// burst of live calls only exhausts the budget when every call lands in one bucket.
// Seeding saturates both aligned windows, matching the media suite's convention.
function seedAmendmentWindow(subject, currentCount, nextCount) {
  const safeSubject = subject.replaceAll("'", "''");
  linkedQuery(`
    insert into public.rate_limits (subject, action, window_start, count)
    select '${safeSubject}', 'agreement.amend',
      to_timestamp(floor(extract(epoch from clock_timestamp()) / 60) * 60) + window_offset,
      count
    from (values (interval '0 seconds', ${currentCount}), (interval '60 seconds', ${nextCount})) as windows(window_offset, count)
    where count > 0
    on conflict (subject, action, window_start) do update set count = excluded.count;
  `);
}

hostedCase("mutation rate limits engage after the documented budget", async () => {
  const { sender, request } = await signedCollaboration("paid");
  const subject = `user:${sender.id}`;
  // Nine counted calls plus one live request is the tenth, so the budget still has
  // room and the stale version proves the request reached the RPC.
  seedAmendmentWindow(subject, 9, 0);
  const boundary = await call("agreement.amend", sender.token, signInput(request.id, 1, paidTerms({ attribution: "Boundary" })));
  assert.equal(boundary.status, 409, `Tenth amendment must stay within budget: ${await boundary.clone().text()}`);
  seedAmendmentWindow(subject, 10, 10);
  await expectError(await call("agreement.amend", sender.token, signInput(request.id, 1, paidTerms({ attribution: "Over budget" }))), 429, "rate_limited");
});

finalResidueSweep();
