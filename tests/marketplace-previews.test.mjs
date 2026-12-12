import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  base, call, createProfile, db, expectError, fetchWithGatewayRetry, finalResidueSweep, hostedCase, onePixelPng,
  payload, portfolioInput, upload, user,
} from "./marketplace-test-helpers.mjs";

// The discovery board shows a member's own key art on the tile. That is a signature per card, so it goes
// through one batch action rather than one media.signDownload per card — the single-path action is capped at
// 30 a minute, which a 50-profile board would blow through before the viewer finished scrolling.
//
// The batch must not become a weaker door: every path still passes the same authorizeDownload check the
// one-sheet hero passes, and a path the viewer may not open comes back as null instead of an error, so one
// private sample cannot fail the whole board.

async function approvedStill(owner, profile, overrides = {}) {
  const path = await upload(owner, "portfolio-private");
  const added = await call("portfolio.add", owner.token, portfolioInput(profile.id, {
    kind: "image", storagePath: path, externalUrl: null, title: "Headshot", ...overrides,
  }));
  assert.equal(added.status, 201, await added.clone().text());
  const item = (await payload(added)).item;
  assert.equal((await db.from("portfolio_items").update({ moderation_status: "approved" }).eq("id", item.id)).error, null);
  return { path, item: { ...item, moderationStatus: "approved" } };
}

/** Rail order is member-controlled through portfolio.reorder, which only accepts the complete set of the
    profile's own samples — so the card art is proven against the real ordering action, not a DB poke. */
async function reorderToFront(owner, profile, first) {
  const { data, error } = await db.from("portfolio_items").select("id").eq("profile_id", profile.id)
    .order("sort_order").order("created_at").order("id");
  assert.equal(error, null);
  const itemIds = [first, ...(data ?? []).map((row) => row.id).filter((id) => id !== first)];
  const result = await call("portfolio.reorder", owner.token, { profileId: profile.id, itemIds });
  assert.equal(result.status, 200, await result.clone().text());
}

async function previews(token, paths, key = randomUUID()) {
  const response = await call("media.signPreviews", token, { paths }, key);
  assert.equal(response.status, 200, await response.clone().text());
  const body = await payload(response);
  return Object.fromEntries(body.previews.map((entry) => [entry.path, entry.media]));
}

hostedCase("media.signPreviews requires a bearer token and an exact body", async () => {
  const noHeader = await fetchWithGatewayRetry(`${base}?action=media.signPreviews`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paths: ["a/b.png"] }),
  });
  await expectError(noHeader, 401, "unauthorized");

  const viewer = await user();
  const bad = [
    { paths: "a/b.png" },
    { paths: [] },
    { paths: [123] },
    { paths: Array.from({ length: 26 }, (_, i) => `u/${i}.png`) },
    { paths: ["u/../secret.png"] },
    { paths: [" u/a.png"] },
    { paths: ["u/a.png"], bucket: "verification-private" },
  ];
  for (const [index, body] of bad.entries()) {
    await expectError(await call("media.signPreviews", viewer.token, body), 422, "validation_failed", `${index}: ${JSON.stringify(body).slice(0, 60)}`);
  }
});

hostedCase("the batch signs exactly what the one-sheet may open and nothing else", async () => {
  const owner = await user();
  const viewer = await user();
  const pendingViewer = await user({ approved: false });
  const profile = await createProfile(owner.id, { visibility: "public" });
  const other = await user();
  const otherProfile = await createProfile(other.id, { visibility: "private" });

  const cleared = await approvedStill(owner, profile);
  const heldBack = await approvedStill(owner, profile, { title: "Unreviewed" });
  assert.equal((await db.from("portfolio_items").update({ moderation_status: "pending" }).eq("id", heldBack.item.id)).error, null);
  const foreign = await approvedStill(other, otherProfile);
  const unknown = `${randomUUID()}/${randomUUID()}.png`;

  const signed = await previews(viewer.token, [cleared.path, heldBack.path, foreign.path, unknown]);
  assert.equal(signed[cleared.path]?.mediaKind, "image", "approved key art on a public profile must sign");
  assert.equal(signed[cleared.path]?.mimeType, "image/png");
  assert.match(signed[cleared.path]?.url ?? "", /token=/);
  assert.equal(signed[heldBack.path], null, "a sample still with a moderator must not sign");
  assert.equal(signed[foreign.path], null, "another member's private media must not sign");
  assert.equal(signed[unknown], null, "a path with no grant must not sign");
  assert.equal(Object.keys(signed).length, 4, "the batch answers exactly the paths it was given");

  const fetched = await fetch(signed[cleared.path].url);
  assert.equal(fetched.status, 200);
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), onePixelPng);

  const anonymousBatch = await previews(pendingViewer.token, [cleared.path]);
  assert.equal(anonymousBatch[cleared.path], null, "an unapproved viewer gets no signature for the same path");
});

hostedCase("a batch asks once per path and leaves an audit row for the previews it signed", async () => {
  const owner = await user();
  const viewer = await user();
  const profile = await createProfile(owner.id, { visibility: "public" });
  const first = await approvedStill(owner, profile);
  const second = await approvedStill(owner, profile, { title: "Second still" });

  const before = await db.from("audit_events").select("id").eq("actor_id", viewer.id).eq("action", "media.preview");
  assert.equal(before.error, null);

  const signed = await previews(viewer.token, [first.path, first.path, second.path]);
  assert.equal(Object.keys(signed).length, 2, "a repeated path must be signed once");
  assert.equal(signed[first.path]?.mediaKind, "image");
  assert.equal(signed[second.path]?.mediaKind, "image");

  const after = await db.from("audit_events").select("action,subject_id,metadata").eq("actor_id", viewer.id).eq("action", "media.preview");
  assert.equal(after.error, null);
  const fresh = (after.data ?? []).filter((row) => !(before.data ?? []).some((old) => old.id === row.id));
  assert.equal(fresh.length, 1, "one board load is one audit row, not one per card");
  assert.match(fresh[0].subject_id, /^[0-9a-f]{64}$/);
  assert.equal(fresh[0].metadata.count, 2);

  const nothing = await previews(viewer.token, [`${randomUUID()}/${randomUUID()}.png`]);
  assert.deepEqual(Object.values(nothing), [null], "a batch that signs nothing still answers per path");
  const untouched = await db.from("audit_events").select("id").eq("actor_id", viewer.id).eq("action", "media.preview");
  assert.equal((untouched.data ?? []).length, fresh.length + (before.data ?? []).length, "signing nothing must not add an audit row");
});

hostedCase("profile.list carries the key art the one-sheet opens with", async () => {
  const owner = await user();
  const viewer = await user();
  const profile = await createProfile(owner.id, { visibility: "public", city: "Kochi" });
  const listed = async () => (await payload(await call("profile.list", viewer.token, {}))).profiles.find((row) => row.id === profile.id);
  assert.equal((await listed())?.previewPath ?? null, null, "a profile with no samples has no card art");

  const link = await call("portfolio.add", owner.token, portfolioInput(profile.id, { title: "Press kit" }));
  assert.equal(link.status, 201, await link.clone().text());
  const clipBytes = Buffer.from("\u0000\u0000\u0000\u0018ftypmp42");
  const clipPath = await upload(owner, "portfolio-private", {
    mimeType: "video/mp4", filename: "reel.mp4", bytes: clipBytes, sizeBytes: clipBytes.length,
  });
  const clip = await call("portfolio.add", owner.token, portfolioInput(profile.id, {
    kind: "video", storagePath: clipPath, externalUrl: null, title: "Reel",
  }));
  assert.equal(clip.status, 201, await clip.clone().text());
  assert.equal((await db.from("portfolio_items").update({ moderation_status: "approved" }).eq("id", (await payload(clip)).item.id)).error, null);
  assert.equal((await listed())?.previewPath ?? null, null, "a reel and a link are not the one-sheet still");

  const still = await approvedStill(owner, profile, { title: "Stage run" });
  assert.equal((await listed())?.previewPath, still.path, "the first approved still is the card art");
  const moved = await approvedStill(owner, profile, { title: "Monsoon" });
  assert.equal((await listed())?.previewPath, still.path, "a newer still does not take over the tile on its own");
  await reorderToFront(owner, profile, moved.item.id);
  assert.equal((await listed())?.previewPath, moved.path, "rail order decides which still the card shows");
});

finalResidueSweep();
