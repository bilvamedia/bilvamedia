import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { actionUrl, actionQuery } = await vite.ssrLoadModule("/marketplace/lib/api.ts");

const uuid = "8f3a1c2d-4b5e-4a6f-9c7d-1e2f3a4b5c6d";

test("a single action name becomes the action parameter", () => {
  assert.equal(actionQuery("session.get"), "action=session.get");
  assert.ok(actionUrl("session.get").endsWith("?action=session.get"));
});

test("extra parameters survive alongside a hyphenated uuid", () => {
  const query = actionQuery(`message.list&request_id=${uuid}&visibility=invite_only&page=2`);
  const params = new URLSearchParams(query);
  assert.equal(params.get("action"), "message.list");
  assert.equal(params.get("request_id"), uuid);
  assert.equal(params.get("visibility"), "invite_only");
  assert.equal(params.get("page"), "2");
});

test("an encoded ampersand stays encoded and decodes to one language value", () => {
  const query = actionQuery(`profile.list&language=English%20%26%20Hindi&city=Mumbai`);
  assert.ok(query.includes("%26"), query);
  assert.ok(!query.includes("%2526"), query);
  const params = new URLSearchParams(query);
  assert.equal(params.get("language"), "English & Hindi");
  assert.equal(params.get("city"), "Mumbai");
  assert.equal(params.size, 3);
});

test("the url and query helpers agree on the serialized search", () => {
  const action = `brief.get&brief_id=${uuid}&preview=%2Ftalent%2Fbriefs`;
  const fromUrl = new URL(actionUrl(action)).search;
  assert.equal(fromUrl, `?${actionQuery(action)}`);
});

test("a trailing action key is refused instead of retargeting the request", () => {
  assert.throws(
    () => actionQuery("profile.list&action=privacy.purge"),
    /action=/,
    "A later action key would silently replace the called action, so the builder must refuse it",
  );
});

await vite.close();
