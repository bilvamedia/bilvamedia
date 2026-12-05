import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { transitionRequest } = await vite.ssrLoadModule("/marketplace/domain/requests.ts");
const { toMarketplaceRequest } = await vite.ssrLoadModule("/marketplace/domain/mappers.ts");

after(() => vite.close());

const sender = { id: "sender", role: "member", verificationStatus: "approved", adultAttestedAt: "2026-01-01T00:00:00.000Z", invitedAt: "2026-01-01T00:00:00.000Z" };
const recipient = { id: "recipient", role: "member", verificationStatus: "approved", adultAttestedAt: "2026-01-01T00:00:00.000Z", invitedAt: "2026-01-01T00:00:00.000Z" };
const moderator = { id: "moderator", role: "moderator", verificationStatus: "approved", adultAttestedAt: "2026-01-01T00:00:00.000Z", invitedAt: "2026-01-01T00:00:00.000Z" };
const base = { id: "request-1", briefId: "brief-1", senderId: "sender", recipientUserId: "recipient", status: "sent", disputedFrom: null, version: 1 };

test("database rows map to camelCase domain objects", () => {
  const request = toMarketplaceRequest({
    id: "request-1", brief_id: "brief-1", sender_id: "sender", recipient_user_id: "recipient",
    status: "sent", disputed_from: null, version: 1,
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(request.senderId, "sender");
  assert.equal(request.recipientUserId, "recipient");
});

test("recipient can accept a sent request", () => {
  const next = transitionRequest(base, recipient, "accept", new Date("2026-01-02T00:00:00.000Z"));
  assert.equal(next.status, "agreement_pending");
  assert.equal(next.version, 2);
});

test("sender cannot accept their own request", () => {
  assert.throws(() => transitionRequest(base, sender, "accept"), /forbidden/);
});

test("stale request versions are rejected", () => {
  assert.throws(() => transitionRequest({ ...base, version: 2 }, recipient, "accept", new Date(), 1), /conflict/);
});

test("sender can withdraw a sent request", () => {
  const withdrawn = transitionRequest(base, sender, "withdraw", new Date());
  assert.equal(withdrawn.status, "withdrawn");
});

test("active cancellation requires the other participant's confirmation", () => {
  const pending = { ...base, status: "agreement_pending", version: 2 };
  assert.equal(transitionRequest(pending, recipient, "cancel", new Date()).status, "cancelled");
  const active = { ...base, status: "active", version: 3 };
  const requested = transitionRequest(active, sender, "cancel", new Date());
  assert.equal(requested.status, "active");
  assert.equal(requested.cancellationRequestedBy, sender.id);
  assert.throws(() => transitionRequest(requested, sender, "confirm_cancel"), /invalid_transition/);
  assert.equal(transitionRequest(requested, recipient, "confirm_cancel", new Date()).status, "cancelled");
  assert.throws(() => transitionRequest({ ...base, status: "submitted" }, sender, "cancel"), /invalid_transition/);
});

test("moderator can resume or cancel a dispute with a reason but cannot accept for the provider", () => {
  const disputed = { ...base, status: "disputed", disputedFrom: "active", version: 4 };
  const resumed = transitionRequest(disputed, moderator, "resume", new Date(), 4, "Evidence reviewed");
  assert.equal(resumed.status, "active");
  assert.equal(transitionRequest(disputed, moderator, "resolve_cancel", new Date(), 4, "Unsafe conduct confirmed").status, "cancelled");
  assert.throws(() => transitionRequest(disputed, moderator, "resume", new Date(), 4), /invalid_submission/);
  assert.throws(() => transitionRequest(base, moderator, "accept"), /forbidden/);
});
