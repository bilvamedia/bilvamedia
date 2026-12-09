import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createServer } from "vite";
import {
  authenticatedDb, base, call, createPublicProfile, db, directRpc, expectError,
  finalResidueSweep, get, hostedCase, linkedQuery, payload, seedProfileLinks, user,
} from "./marketplace-test-helpers.mjs";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { messageInputSchema, requestCreateInputSchema, requestTransitionInputSchema, messageSendInputSchema } = await vite.ssrLoadModule("/marketplace/schemas.ts");
after(() => vite.close());
const id = () => randomUUID();
const actions = ["request.create", "request.list", "request.get", "request.transition", "message.list", "message.send"];
const createInput = (briefId, recipientUserId) => ({ briefId, recipientUserId });
const transitionInput = (requestId, action, expectedVersion = 1, reason) => ({ requestId, action, expectedVersion, ...(reason === undefined ? {} : { reason }) });
const sendInput = (requestId, body = "  Hello collaborator  ", clientMessageId = randomUUID()) => ({ requestId, body, clientMessageId });

async function rawGet(query, token) {
  return fetch(`${base}?${query}`, { headers: { Authorization: `Bearer ${token}` } });
}

async function providerProfile(userId) {
  const profile = await createPublicProfile(userId, {
    languages: ["English", "Hindi"], collaboration_modes: ["skill_exchange", "barter", "paid"],
  });
  await seedProfileLinks(profile.id, { roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"] });
  return profile;
}

async function publishedBrief(ownerId) {
  const { data, error } = await db.from("briefs").insert({
    owner_id: ownerId, title: "Synthetic narration", description: "Narrate a synthetic documentary.",
    role_ids: ["voice-over-reader"], skill_ids: ["narrator-documentary"], deliverables: "One clean recording.",
    acceptance_criteria: "Clear audio.", deadline: "2099-12-31", city: "Hyderabad", remote: true,
    languages: ["English"], collaboration_mode: "skill_exchange", reciprocal_deliverable: null,
    budget_min: null, budget_max: null, currency: null, payment_channel: null,
    usage_rights: "Synthetic documentary", attribution: "Synthetic credit", revision_limit: 1,
    cancellation_terms: "Cancel before work begins.", visibility: "verified", status: "published",
  }).select("*").single();
  assert.equal(error, null);
  return data;
}

async function fixture() {
  const sender = await user();
  const recipient = await user();
  const profile = await providerProfile(recipient.id);
  const brief = await publishedBrief(sender.id);
  return { sender, recipient, profile, brief };
}

async function create(sender, brief, recipient = sender, key = randomUUID()) {
  const response = await call("request.create", sender.token, createInput(brief.id, recipient.id), key);
  assert.equal(response.status, 201, await response.clone().text());
  return (await payload(response)).request;
}

async function transition(actor, requestId, action, expectedVersion = 1, reason, key = randomUUID()) {
  const response = await call("request.transition", actor.token, transitionInput(requestId, action, expectedVersion, reason), key);
  assert.equal(response.status, 200, await response.clone().text());
  return payload(response);
}

async function send(actor, requestId, body, clientMessageId = randomUUID(), key = randomUUID()) {
  const response = await call("message.send", actor.token, sendInput(requestId, body, clientMessageId), key);
  assert.equal(response.status, 201, await response.clone().text());
  return (await payload(response)).message;
}

async function setStatus(requestId, status, overrides = {}) {
  const result = await db.from("requests").update({ status, version: 1, disputed_from: null, cancellation_requested_by: null, completion_confirmed_by: null, ...overrides }).eq("id", requestId).select("*").single();
  assert.equal(result.error, null);
  return result.data;
}

test("Task 9 schemas are strict, normalized, Unicode-bounded, and mode-specific", () => {
  const requestId = id();
  assert.equal(messageInputSchema.safeParse({ body: "hello", extra: true }).success, false, "Shared message schema must reject unknown fields");
  assert.equal(requestCreateInputSchema.safeParse(createInput(requestId, id())).success, true);
  assert.equal(requestCreateInputSchema.safeParse({ ...createInput(requestId, id()), extra: true }).success, false);
  assert.equal(messageInputSchema.safeParse({ body: " hello " }).success, true);
  assert.equal(messageInputSchema.safeParse({ body: "hello", extra: true }).success, false);
  assert.equal(messageInputSchema.safeParse({ body: "a\0b" }).success, false);
  assert.equal(messageInputSchema.safeParse({ body: "😀".repeat(4000) }).success, true);
  assert.equal(messageInputSchema.safeParse({ body: "😀".repeat(4001) }).success, false);
  assert.equal(messageSendInputSchema.safeParse(sendInput(requestId)).success, true);
  assert.equal(messageSendInputSchema.safeParse({ ...sendInput(requestId), extra: true }).success, false);
  for (const action of ["accept", "decline", "withdraw", "cancel", "confirm_cancel", "open_dispute"]) {
    assert.equal(requestTransitionInputSchema.safeParse(transitionInput(requestId, action)).success, true);
    assert.equal(requestTransitionInputSchema.safeParse(transitionInput(requestId, action, 1, "No reason")).success, false);
  }
  for (const action of ["resolve_cancel", "resume"]) {
    assert.equal(requestTransitionInputSchema.safeParse(transitionInput(requestId, action)).success, false);
    assert.equal(requestTransitionInputSchema.safeParse(transitionInput(requestId, action, 1, "  Reviewed  ")).success, true);
    assert.equal(requestTransitionInputSchema.safeParse(transitionInput(requestId, action, 1, "😀".repeat(1001))).success, false);
    assert.equal(requestTransitionInputSchema.safeParse(transitionInput(requestId, action, 1, "bad\0reason")).success, false);
  }
  for (const action of ["activate", "submit", "confirm_completion", "unknown"]) {
    assert.equal(requestTransitionInputSchema.safeParse(transitionInput(requestId, action)).success, false);
  }
  for (const value of [0, -1, 1.5, 2147483648, "1", null]) {
    assert.equal(requestTransitionInputSchema.safeParse(transitionInput(requestId, "accept", value)).success, false);
  }
});

hostedCase("all Task 9 actions reject invalid authentication and unverified/inactive actors", async () => {
  const { sender, brief, recipient } = await fixture();
  const pending = await user({ approved: false });
  const inactive = await user();
  await db.from("marketplace_users").update({ suspended_at: new Date().toISOString() }).eq("id", inactive.id);
  const request = await create(sender, brief, recipient);
  for (const action of actions) {
    await expectError(await fetch(`${base}?action=${action}`, {
      method: "POST", headers: { Authorization: "Bearer malformed", "Content-Type": "application/json" }, body: "{}",
    }), 401, "unauthorized");
    const isWrite = ["request.create", "request.transition", "message.send"].includes(action);
    const body = action === "request.create" ? createInput(brief.id, recipient.id)
      : action === "request.transition" ? transitionInput(request.id, "accept") : sendInput(request.id);
    const query = action === "request.get" || action === "message.list" ? `&request_id=${request.id}` : "";
    for (const [actor, code] of [[pending, "verification_required"], [inactive, "account_suspended"]]) {
      const response = isWrite ? await call(action, actor.token, body) : await get(`${action}${query}`, actor.token);
      await expectError(response, 403, code);
    }
  }
});

hostedCase("create enforces ownership, recipient eligibility, invites, matching, blocks, duplicates, and conversation", async () => {
  const { sender, recipient, profile, brief } = await fixture();
  const outsider = await user();
  await expectError(await call("request.create", outsider.token, createInput(brief.id, recipient.id)), 404, "brief_not_found");
  await expectError(await call("request.create", sender.token, createInput(brief.id, sender.id)), 422, "invalid_submission");
  await db.from("marketplace_users").update({ verification_status: "pending" }).eq("id", recipient.id);
  await expectError(await call("request.create", sender.token, createInput(brief.id, recipient.id)), 403, "verification_required");
  await db.from("marketplace_users").update({ verification_status: "approved" }).eq("id", recipient.id);
  for (const [column, value] of [["status", "draft"], ["status", "closed"], ["deadline", "2000-01-01"]]) {
    await db.from("briefs").update({ [column]: value }).eq("id", brief.id);
    await expectError(await call("request.create", sender.token, createInput(brief.id, recipient.id)), column === "deadline" ? 409 : 404, column === "deadline" ? "profile_unavailable" : "brief_not_found");
    await db.from("briefs").update({ [column]: column === "deadline" ? brief.deadline : "published" }).eq("id", brief.id);
  }
  await db.from("briefs").update({ visibility: "invite_only" }).eq("id", brief.id);
  await expectError(await call("request.create", sender.token, createInput(brief.id, recipient.id)), 403, "invitation_required");
  await db.from("brief_invites").insert({ brief_id: brief.id, user_id: recipient.id, invited_by: sender.id });
  const mismatches = [
    ["visibility", "private"], ["availability_status", "unavailable"], ["collaboration_modes", ["barter"]],
    ["city", "Mumbai"], ["languages", ["Hindi"]],
  ];
  for (const [column, value] of mismatches) {
    await db.from("talent_profiles").update({ [column]: value }).eq("id", profile.id);
    if (column === "city") await db.from("briefs").update({ remote: false }).eq("id", brief.id);
    await expectError(await call("request.create", sender.token, createInput(brief.id, recipient.id)), 409, "profile_unavailable");
    await db.from("talent_profiles").update({ [column]: profile[column] }).eq("id", profile.id);
    if (column === "city") await db.from("briefs").update({ remote: true }).eq("id", brief.id);
  }
  await db.from("profile_roles").delete().eq("profile_id", profile.id);
  await expectError(await call("request.create", sender.token, createInput(brief.id, recipient.id)), 409, "profile_unavailable");
  await seedProfileLinks(profile.id, { roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"] });
  await db.from("profile_skills").delete().eq("profile_id", profile.id);
  await expectError(await call("request.create", sender.token, createInput(brief.id, recipient.id)), 409, "profile_unavailable");
  await seedProfileLinks(profile.id, { roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"] });
  await db.from("blocks").insert({ blocker_id: recipient.id, blocked_id: sender.id });
  await expectError(await call("request.create", sender.token, createInput(brief.id, recipient.id)), 403, "blocked");
  await db.from("blocks").delete().eq("blocker_id", recipient.id).eq("blocked_id", sender.id);
  const request = await create(sender, brief, recipient);
  assert.equal(request.status, "sent");
  assert.equal(request.version, 1);
  const conversation = await db.from("conversations").select("id,request_id").eq("request_id", request.id).single();
  assert.equal(conversation.error, null);
  await expectError(await call("request.create", sender.token, createInput(brief.id, recipient.id)), 409, "request_exists");
  const { data: jobs } = await db.from("jobs").select("dedupe_key").eq("dedupe_key", `request_received:${request.id}`);
  assert.equal(jobs.length, 1);
});

hostedCase("HTTP and direct RPC reject malformed payloads/control arguments without idempotency residue", async () => {
  const { sender, brief, recipient } = await fixture();
  const requestId = id();
  const validCreate = createInput(brief.id, recipient.id);
  const validTransition = transitionInput(requestId, "accept");
  const validSend = sendInput(requestId);
  for (const [action, valid] of [["request.create", validCreate], ["request.transition", validTransition], ["message.send", validSend]]) {
    await expectError(await call(action, sender.token, { ...valid, unknown: true }), 422, "validation_failed");
  }
  await expectError(await call("message.send", sender.token, { ...validSend, body: "bad\0body" }), 422, "validation_failed");
  await expectError(await call("request.transition", sender.token, transitionInput(requestId, "resolve_cancel", 1, "bad\0reason")), 422, "validation_failed");
  const malformed = [
    ["marketplace_request_create", null], ["marketplace_request_create", []],
    ["marketplace_request_create", { ...validCreate, extra: true }],
    ["marketplace_request_create", { ...validCreate, briefId: "bad" }],
    ["marketplace_request_create", { ...validCreate, recipientUserId: 42 }],
    ["marketplace_request_create", { ...validCreate, recipientUserId: null }],
    ["marketplace_request_transition", { ...validTransition, reason: null }],
    ["marketplace_request_transition", { ...validTransition, expectedVersion: true }],
    ["marketplace_request_transition", { ...validTransition, expectedVersion: "1" }],
    ["marketplace_request_transition", { ...validTransition, expectedVersion: 1.5 }],
    ["marketplace_request_transition", { ...validTransition, expectedVersion: 2147483648 }],
    ["marketplace_request_transition", { ...validTransition, action: "activate" }],
    ["marketplace_request_transition", transitionInput(requestId, "resolve_cancel")],
    ["marketplace_request_transition", transitionInput(requestId, "resume", 1, "ok")],
    ["marketplace_message_send", { ...validSend, body: null }],
    ["marketplace_message_send", { ...validSend, body: " " }],
    ["marketplace_message_send", { ...validSend, body: "😀".repeat(4001) }],
    ["marketplace_message_send", { ...validSend, clientMessageId: {} }],
  ];
  const key = randomUUID();
  for (const [rpc, body] of malformed) {
    const result = await directRpc(rpc, sender.id, body, { key });
    assert.equal(result.error?.message.startsWith("invalid_submission:"), true, `${rpc}: ${JSON.stringify(body)} must be safely invalid`);
  }
  // JSONB cannot represent U+0000, so the transport rejects NUL before any RPC body runs.
  for (const [rpc, body] of [["marketplace_request_transition", transitionInput(requestId, "resume", 1, "ok\0bad")], ["marketplace_message_send", { ...validSend, body: "ok\0bad" }]]) {
    const result = await directRpc(rpc, sender.id, body, { key });
    assert.ok(result.error, `${rpc} must reject an embedded NUL payload`);
  }
  const controls = [
    { p_actor: null }, { p_route: "marketplace_brief_create" }, { p_key: "short" },
    { p_key: "x".repeat(129) }, { p_request_hash: "BAD" }, { p_request_hash: "A".repeat(64) },
    { p_correlation_id: "bad" },
  ];
  for (const override of controls) {
    const args = { p_actor: sender.id, p_route: "marketplace_request_create", p_key: key, p_request_hash: createHash("sha256").update(JSON.stringify(validCreate)).digest("hex"), p_payload: validCreate, p_correlation_id: randomUUID(), ...override };
    const result = await db.rpc("marketplace_request_create", args);
    assert.equal(result.error?.message.startsWith("invalid_submission:"), true, JSON.stringify(override));
  }
  const { data: reservations } = await db.from("idempotency_keys").select("key").eq("actor_id", sender.id);
  assert.deepEqual(reservations, []);
});

hostedCase("every Task 9 lifecycle transition enforces actors, versions, moderation, and Task 10 boundaries", async () => {
  const { sender, recipient, brief } = await fixture();
  const moderator = await user({ role: "moderator" });
  const outsider = await user();
  let request = await create(sender, brief, recipient);
  for (const action of ["activate", "submit", "confirm_completion"]) {
    await expectError(await call("request.transition", sender.token, transitionInput(request.id, action)), 422, "validation_failed");
  }
  await expectError(await call("request.transition", outsider.token, transitionInput(request.id, "accept")), 403, "forbidden");
  await expectError(await call("request.transition", moderator.token, transitionInput(request.id, "accept")), 403, "forbidden");
  await expectError(await call("request.transition", sender.token, transitionInput(request.id, "accept")), 409, "invalid_transition");
  await expectError(await call("request.transition", recipient.token, transitionInput(request.id, "withdraw")), 409, "invalid_transition");
  await expectError(await call("request.transition", recipient.token, transitionInput(request.id, "accept", 2)), 409, "version_conflict");
  request = (await transition(recipient, request.id, "accept", 1)).request;
  assert.equal(request.status, "agreement_pending");
  request = (await transition(sender, request.id, "cancel", 2)).request;
  assert.equal(request.status, "cancelled");
  request = await create(sender, brief, recipient);
  request = (await transition(recipient, request.id, "decline", 1)).request;
  assert.equal(request.status, "declined");
  request = await create(sender, brief, recipient);
  request = (await transition(sender, request.id, "withdraw", 1)).request;
  assert.equal(request.status, "withdrawn");
  request = await create(sender, brief, recipient);
  await transition(recipient, request.id, "accept", 1);
  await setStatus(request.id, "active", { version: 2 });
  const pending = await transition(recipient, request.id, "cancel", 2);
  assert.equal(pending.cancellationPending, true);
  assert.equal(pending.request.cancellationRequestedBy, recipient.id);
  assert.equal(pending.request.version, 3);
  await expectError(await call("request.transition", recipient.token, transitionInput(request.id, "confirm_cancel", 3)), 409, "invalid_transition");
  request = (await transition(sender, request.id, "confirm_cancel", 3)).request;
  assert.equal(request.status, "cancelled");
  assert.equal(request.cancellationRequestedBy, null);
  request = await create(sender, brief, recipient);
  await transition(recipient, request.id, "accept", 1);
  await setStatus(request.id, "submitted", { version: 2 });
  request = (await transition(sender, request.id, "open_dispute", 2)).request;
  assert.equal(request.status, "disputed");
  assert.equal(request.disputedFrom, "submitted");
  await expectError(await call("request.transition", sender.token, transitionInput(request.id, "resolve_cancel", 3, "Reason")), 403, "forbidden");
  await expectError(await call("request.transition", moderator.token, transitionInput(request.id, "resolve_cancel", 3)), 422, "validation_failed");
  request = (await transition(moderator, request.id, "resume", 3, "  Reviewed evidence  ")).request;
  assert.equal(request.status, "submitted");
  assert.equal(request.disputedFrom, null);
  await setStatus(request.id, "disputed", { version: 3, disputed_from: "active" });
  request = (await transition(moderator, request.id, "resolve_cancel", 3, "Cancellation approved")).request;
  assert.equal(request.status, "cancelled");
});

hostedCase("cached create replays reject advancement, deletion, and changed current prerequisites", async () => {
  const { sender, recipient, profile, brief } = await fixture();
  const outsider = await user();
  const key = randomUUID();
  const input = createInput(brief.id, recipient.id);
  const first = await call("request.create", sender.token, input, key);
  assert.equal(first.status, 201);
  const request = (await payload(first)).request;
  assert.equal((await payload(await call("request.create", sender.token, input, key))).request.id, request.id);
  await expectError(await call("request.create", sender.token, { ...input, recipientUserId: outsider.id }, key), 409, "idempotency_conflict");
  await db.from("requests").update({ status: "agreement_pending", version: 2 }).eq("id", request.id);
  await expectError(await call("request.create", sender.token, input, key), 409, "invalid_transition");
  await setStatus(request.id, "sent");
  const changes = [
    ["marketplace_users", sender.id, "suspended_at", new Date().toISOString(), null, [403, "account_suspended"]],
    ["marketplace_users", recipient.id, "verification_status", "pending", "approved", [403, "verification_required"]],
    ["briefs", brief.id, "status", "closed", "published", [404, "brief_not_found"]],
    ["briefs", brief.id, "deadline", "2000-01-01", brief.deadline, [409, "profile_unavailable"]],
    ["talent_profiles", profile.id, "visibility", "private", profile.visibility, [409, "profile_unavailable"]],
    ["talent_profiles", profile.id, "availability_status", "unavailable", profile.availability_status, [409, "profile_unavailable"]],
  ];
  for (const [table, rowId, column, value, restore, [status, code]] of changes) {
    await db.from(table).update({ [column]: value }).eq("id", rowId);
    await expectError(await call("request.create", sender.token, input, key), status, code);
    await db.from(table).update({ [column]: restore }).eq("id", rowId);
  }
  await db.from("briefs").update({ visibility: "invite_only" }).eq("id", brief.id);
  await expectError(await call("request.create", sender.token, input, key), 403, "invitation_required");
  await db.from("brief_invites").insert({ brief_id: brief.id, user_id: recipient.id, invited_by: sender.id });
  await db.from("brief_invites").delete().eq("brief_id", brief.id).eq("user_id", recipient.id);
  await expectError(await call("request.create", sender.token, input, key), 403, "invitation_required");
  await db.from("brief_invites").insert({ brief_id: brief.id, user_id: recipient.id, invited_by: sender.id });
  await db.from("blocks").insert({ blocker_id: sender.id, blocked_id: recipient.id });
  await expectError(await call("request.create", sender.token, input, key), 403, "blocked");
  await db.from("blocks").delete().eq("blocker_id", sender.id).eq("blocked_id", recipient.id);
  await db.from("requests").delete().eq("id", request.id);
  await expectError(await call("request.create", sender.token, input, key), 409, "invalid_transition");
});

hostedCase("a blocked pair keeps the block on every representation the composer reads", async () => {
  const { sender, recipient, brief } = await fixture();
  const request = await create(sender, brief, recipient);
  assert.equal((await (await get(`request.get&request_id=${request.id}`, sender.token)).json()).request.messagingBlocked, false);
  await db.from("blocks").insert({ blocker_id: recipient.id, blocked_id: sender.id });
  assert.equal((await (await get(`request.get&request_id=${request.id}`, sender.token)).json()).request.messagingBlocked, true, "the read must report the block in either direction");
  const accepted = await payload(await call("request.transition", recipient.token, transitionInput(request.id, "accept", 1), randomUUID()));
  assert.equal(accepted.request.status, "agreement_pending");
  assert.equal(accepted.request.messagingBlocked, true, "the write response must carry the block, not only the read");
  await db.from("blocks").delete().eq("blocker_id", recipient.id).eq("blocked_id", sender.id);
  assert.equal((await (await get(`request.get&request_id=${request.id}`, sender.token)).json()).request.messagingBlocked, false, "lifting the block must reopen messaging");
});

hostedCase("cached transition replays reject version/state/role/eligibility changes", async () => {
  const { sender, recipient, brief } = await fixture();
  const request = await create(sender, brief, recipient);
  const key = randomUUID();
  const input = transitionInput(request.id, "accept", 1);
  assert.equal((await call("request.transition", recipient.token, input, key)).status, 200);
  assert.equal((await call("request.transition", recipient.token, input, key)).status, 200);
  await db.from("requests").update({ version: 3 }).eq("id", request.id);
  await expectError(await call("request.transition", recipient.token, input, key), 409, "version_conflict");
  await db.from("requests").update({ version: 1, status: "sent" }).eq("id", request.id);
  await db.from("marketplace_users").update({ verification_status: "pending" }).eq("id", recipient.id);
  await expectError(await call("request.transition", recipient.token, input, key), 403, "verification_required");
  await db.from("marketplace_users").update({ verification_status: "approved" }).eq("id", recipient.id);
  const moderator = await user({ role: "moderator" });
  await setStatus(request.id, "disputed", { disputed_from: "active" });
  const modInput = transitionInput(request.id, "resume", 1, "Reviewed");
  assert.equal((await call("request.transition", moderator.token, modInput, randomUUID())).status, 200);
  await setStatus(request.id, "disputed", { disputed_from: "active" });
  const modKey = randomUUID();
  assert.equal((await call("request.transition", moderator.token, modInput, modKey)).status, 200);
  await db.from("marketplace_users").update({ role: "member" }).eq("id", moderator.id);
  await expectError(await call("request.transition", moderator.token, modInput, modKey), 403, "forbidden");
});

hostedCase("message idempotency conflicts, replay checks, notifications, Unicode, and blocking are durable", async () => {
  const { sender, recipient, brief } = await fixture();
  const request = await create(sender, brief, recipient);
  const clientMessageId = randomUUID();
  const body = "  " + "😀".repeat(4000) + "  ";
  const first = await send(sender, request.id, body, clientMessageId);
  assert.equal(first.body, body.trim());
  assert.equal([...first.body].length, 4000);
  const replay = await send(sender, request.id, body, clientMessageId, randomUUID());
  assert.equal(replay.id, first.id);
  await expectError(await call("message.send", sender.token, sendInput(request.id, "Different", clientMessageId)), 409, "idempotency_conflict");
  const key = randomUUID();
  const input = sendInput(request.id, "Replay body", randomUUID());
  assert.equal((await call("message.send", sender.token, input, key)).status, 201);
  const { data: jobs } = await db.from("jobs").select("dedupe_key").eq("dedupe_key", `message:${first.conversationId}:${sender.id}:${clientMessageId}`);
  assert.equal(jobs.length, 1);
  await db.from("blocks").insert({ blocker_id: recipient.id, blocked_id: sender.id });
  await expectError(await call("message.send", sender.token, input, key), 403, "blocked");
  await db.from("blocks").delete().eq("blocker_id", recipient.id).eq("blocked_id", sender.id);
  await setStatus(request.id, "declined", { version: 2 });
  await expectError(await call("message.send", sender.token, input, key), 409, "invalid_transition");
  await expectError(await call("message.send", sender.token, sendInput(request.id, "New message")), 409, "invalid_transition");
  await setStatus(request.id, "sent");
  await db.from("marketplace_users").update({ suspended_at: new Date().toISOString() }).eq("id", sender.id);
  await expectError(await call("message.send", sender.token, input, key), 403, "account_suspended");
  assert.equal((await get(`message.list&request_id=${request.id}`, recipient.token)).status, 200, "Blocks never remove participant read access");
});

hostedCase("participant-only reads, API ACLs, notification isolation, and deterministic query validation", async () => {
  const { sender, recipient, brief } = await fixture();
  const moderator = await user({ role: "moderator" });
  const outsider = await user();
  const request = await create(sender, brief, recipient);
  await send(sender, request.id, "Private synthetic body");
  assert.equal((await payload(await get("request.list", sender.token))).requests.length, 1);
  assert.equal((await payload(await get(`request.get&request_id=${request.id}`, recipient.token))).request.id, request.id);
  for (const actor of [moderator, outsider]) {
    await expectError(await get(`request.get&request_id=${request.id}`, actor.token), 404, "request_not_found");
    await expectError(await get(`message.list&request_id=${request.id}`, actor.token), 403, "forbidden");
  }
  const client = authenticatedDb(sender.token);
  for (const table of ["requests", "conversations", "messages"]) {
    for (const method of ["select", "insert", "update", "delete"]) {
      const query = client.from(table)[method](method === "select" ? "*" : method === "insert" ? {} : {});
      const { error } = method === "select" ? await query : await query.eq("id", method === "insert" ? request.id : randomUUID());
      assert.equal(error?.code, "42501", `${table}.${method} must fail with permission denied`);
    }
  }
  const { data: notifications } = await db.from("notifications").select("*").eq("user_id", recipient.id).order("created_at").order("id");
  assert.equal(notifications?.length, 2, "The request and the message each notify the counterparty once");
  assert.equal(JSON.stringify(notifications).includes("Private synthetic body"), false);
  assert.equal((await client.from("notifications").select("*").eq("user_id", recipient.id)).data?.length, 0);
  assert.equal((await client.from("notifications").select("*").eq("user_id", sender.id)).data?.length, 0, "A sender gets no notification for their own message");
  const recipientClient = authenticatedDb(recipient.token);
  assert.equal((await recipientClient.from("notifications").select("*").eq("user_id", recipient.id)).data?.length, 2);
  await db.from("marketplace_users").update({ suspended_at: new Date().toISOString() }).eq("id", recipient.id);
  assert.equal((await recipientClient.from("notifications").select("*").eq("user_id", recipient.id)).data?.length, 0);
  await db.from("marketplace_users").update({ suspended_at: null }).eq("id", recipient.id);
  for (const query of [
    `request.get`, `request.get&request_id=`, `request.get&request_id=bad`,
    `request.get&request_id=${request.id}&request_id=${request.id}`, `request.get&request_id=${request.id}&unknown=x`,
    `request.list&status=sent`, `message.list&request_id=${request.id}&limit=500`,
  ]) await expectError(await rawGet(`action=${query}`, sender.token), 422, "validation_failed");
});

hostedCase("request/message ordering is deterministic with duplicate timestamps and hard caps", async () => {
  const { sender, recipient, brief } = await fixture();
  const requests = [];
  for (let index = 0; index < 201; index += 1) {
    const result = await directRpc("marketplace_request_create", sender.id, createInput(brief.id, recipient.id));
    assert.equal(result.error, null);
    const row = result.data.body.request;
    requests.push(row);
    if (index < 200) await db.from("requests").update({ status: "declined", version: 2 }).eq("id", row.id);
  }
  const ids = requests.map((row) => row.id).sort();
  const timestamp = "2026-01-01T00:00:00.000Z";
  await db.from("requests").update({ updated_at: timestamp }).in("id", ids);
  const listed = (await payload(await get("request.list", sender.token))).requests;
  assert.equal(listed.length, 200);
  assert.deepEqual(listed.map((row) => row.id), ids.slice(0, 200));
  const request = requests.at(-1);
  const conversation = (await db.from("conversations").select("id").eq("request_id", request.id).single()).data;
  const inserted = await db.from("messages").insert(Array.from({ length: 501 }, (_, index) => ({
    conversation_id: conversation.id, sender_id: sender.id, client_message_id: randomUUID(), body: `Synthetic ${index}`,
  }))).select("id");
  assert.equal(inserted.error, null);
  const messageIds = inserted.data.map((row) => row.id).sort();
  await db.from("messages").update({ created_at: timestamp }).in("id", messageIds);
  const response = await get(`message.list&request_id=${request.id}`, recipient.token);
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await payload(response)).messages;
  assert.equal(body.length, 500);
  assert.deepEqual(body.map((row) => row.id), messageIds.slice(0, 500));
});

hostedCase("collaboration writes are transactional and private bodies never enter metadata/jobs/log responses", async () => {
  const { sender, recipient, brief } = await fixture();
  const request = await create(sender, brief, recipient);
  const privateBody = `PRIVATE-${randomUUID()}`;
  await send(sender, request.id, privateBody);
  await transition(recipient, request.id, "accept", 1);
  const { data: audits } = await db.from("audit_events").select("metadata").eq("subject_id", request.id);
  assert.equal(JSON.stringify(audits).includes(privateBody), false);
  assert.equal(JSON.stringify(audits).includes(recipient.id), false);
  const { data: jobs } = await db.from("jobs").select("payload,last_error").contains("payload", { userId: recipient.id });
  assert.equal(JSON.stringify(jobs).includes(privateBody), false);
  const { data: analytics } = await db.from("analytics_events").select("properties").eq("actor_id", sender.id);
  assert.equal(JSON.stringify(analytics).includes(privateBody), false);
  for (const response of [await get("request.list", sender.token), await get(`message.list&request_id=${request.id}`, sender.token)]) {
    const text = await response.text();
    assert.equal(text.includes(JSON.stringify(privateBody).slice(1, -1)), response.url.includes("message.list"));
  }
  const conflict = await call("message.send", sender.token, sendInput(request.id, `DIFFERENT-${randomUUID()}`, (await db.from("messages").select("client_message_id").eq("conversation_id", (await db.from("conversations").select("id").eq("request_id", request.id).single()).data.id).limit(1).single()).data.client_message_id));
  assert.equal(JSON.stringify(await conflict.json()).includes(privateBody), false);
});

hostedCase("reciprocal concurrent creates lock both pair memberships without deadlocking", async () => {
  const ann = await user();
  const bob = await user();
  await providerProfile(bob.id);
  await providerProfile(ann.id);
  const briefA = await publishedBrief(ann.id);
  const briefB = await publishedBrief(bob.id);
  for (let round = 0; round < 3; round += 1) {
    const responses = await Promise.all([
      call("request.create", ann.token, createInput(briefA.id, bob.id)),
      call("request.create", bob.token, createInput(briefB.id, ann.id)),
    ]);
    const created = [];
    for (const response of responses) {
      const text = await response.clone().text();
      assert.equal(response.status, 201, `Reciprocal create round ${round} failed: ${text}`);
      created.push((await payload(response)).request);
    }
    for (const row of created) await setStatus(row.id, "declined");
  }
});

hostedCase("concurrent sends sharing a client message ID return one stored message and one notification", async () => {
  const { sender, recipient, brief } = await fixture();
  const request = await create(sender, brief, recipient);
  const clientMessageId = randomUUID();
  const responses = await Promise.all(Array.from({ length: 3 }, () => call("message.send", sender.token, sendInput(request.id, "  Concurrent duplicate  ", clientMessageId))));
  const bodies = [];
  for (const response of responses) {
    assert.equal(response.status, 201, await response.clone().text());
    bodies.push((await payload(response)).message);
  }
  assert.equal(new Set(bodies.map((message) => message.id)).size, 1, "Every concurrent send must return the same stored message");
  const conversation = (await db.from("conversations").select("id").eq("request_id", request.id).single()).data;
  const { data: rows } = await db.from("messages").select("body").eq("conversation_id", conversation.id).eq("client_message_id", clientMessageId);
  assert.deepEqual(rows.map((row) => row.body), ["Concurrent duplicate"]);
  const { count } = await db.from("notifications").select("id", { count: "exact", head: true })
    .eq("user_id", recipient.id).eq("type", "message_received");
  assert.equal(count, 1, "A duplicate concurrent send must not queue a second notification");
});

finalResidueSweep();
