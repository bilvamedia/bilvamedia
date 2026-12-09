import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { canEnterMarketplace, canUseVerifiedFeatures } = await vite.ssrLoadModule("/marketplace/lib/access.ts");

const approved = { id: "u1", role: "member", verificationStatus: "approved", adultAttestedAt: "2026-01-01T00:00:00.000Z", invitedAt: "2026-01-01T00:00:00.000Z" };

test("signed-in adults can enter the marketplace", () => assert.equal(canEnterMarketplace(approved), true));
test("signed-out visitors cannot enter", () => assert.equal(canEnterMarketplace(null), false));
test("adult attestation is required", () => assert.equal(canEnterMarketplace({ ...approved, adultAttestedAt: null }), false));
test("verified features require approval and no suspension", () => assert.equal(canUseVerifiedFeatures(approved), true));
test("pending verification cannot use verified features", () => assert.equal(canUseVerifiedFeatures({ ...approved, verificationStatus: "pending" }), false));
test("uninvited adults cannot use verified features", () => assert.equal(canUseVerifiedFeatures({ ...approved, invitedAt: null }), false));

await vite.close();
