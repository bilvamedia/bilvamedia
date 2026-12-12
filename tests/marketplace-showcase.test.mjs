import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

// The showcase layer is presentation logic, so it is tested as pure functions: which frame a sample gets,
// what the billing block says, and — the part that used to be a guess in the UI — whether the viewer can
// actually sign the file. That last predicate mirrors media.ts authorizeDownload; if the two ever disagree
// the page would promise a clip it then fails to open.
const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { frameFor, faceFor, monogramFrom, billingBlock, canOpenMedia, faceState, keyArtFor, previewPathsFor, SAMPLE_FRAMES, SAMPLE_SHEET_LABEL } = await vite.ssrLoadModule("/marketplace/lib/showcase.ts");

after(() => vite.close());

const item = (over = {}) => ({
  id: "i1", profileId: "p1", kind: "link", storagePath: null, externalUrl: "https://example.com/reel",
  title: "Short film — Lead, 'Monsoon Lane'", description: "", rightsDeclaredAt: "2026-01-01T00:00:00.000Z",
  moderationStatus: "approved", moderationReason: null, sortOrder: 0,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over,
});

test("a sample gets the frame of the medium it is watched in", () => {
  assert.equal(frameFor(item({ kind: "video", storagePath: "a/b.mp4" })).frame, "reel");
  assert.equal(frameFor(item({ kind: "image", storagePath: "a/b.jpg" })).frame, "still");
  assert.equal(frameFor(item({ kind: "link" })).frame, "read");
});

test("a media kind with no file behind it falls back to the page frame instead of an empty player", () => {
  assert.equal(frameFor(item({ kind: "video", storagePath: null })).frame, "read");
  assert.equal(frameFor(item({ kind: "image", storagePath: null })).frame, "read");
});

test("the frame eyebrow names the format a casting director scans for", () => {
  assert.equal(frameFor(item({ kind: "video", storagePath: "a/b.mp4" })).eyebrow, "Clip");
  assert.equal(frameFor(item({ kind: "image", storagePath: "a/b.jpg" })).eyebrow, "Still");
  assert.equal(frameFor(item({ kind: "link" })).eyebrow, "Link");
});

test("the monogram is built from the title it is given", () => {
  assert.equal(monogramFrom("Monsoon Lane"), "ML");
  assert.equal(monogramFrom("the salt city"), "SC");
  assert.equal(monogramFrom("Reel"), "R");
});

test("an unusable title still yields a monogram rather than an invented one", () => {
  for (const title of ["", "   ", "...", "—•—", "1234 5678"]) {
    const value = monogramFrom(title);
    assert.equal(typeof value, "string");
    assert.ok(value.length >= 1 && value.length <= 2, `${JSON.stringify(title)} => ${JSON.stringify(value)}`);
  }
});

test("the billing block lists roles, then skills, then place and languages", () => {
  const profile = {
    city: "Mumbai", languages: ["Hindi", "English"], roles: ["actor", "director"], skills: ["actor-screen"],
    headline: "Screen actor", slug: "anaya",
  };
  const labels = { actor: "Actor", director: "Director", "actor-screen": "Screen acting" };
  assert.deepEqual(billingBlock(profile, labels), ["Actor", "Director", "Screen acting", "Mumbai", "Hindi / English"]);
});

test("the billing block drops blanks and never repeats a label", () => {
  const profile = { city: "", languages: [], roles: ["actor", "actor"], skills: ["actor-screen"], headline: "x", slug: "s" };
  const labels = { actor: "Actor", "actor-screen": "Actor" };
  assert.deepEqual(billingBlock(profile, labels), ["Actor"]);
});

test("a role or skill the viewer has no label for is left out rather than shown as its id", () => {
  const profile = { city: "Pune", languages: ["Marathi"], roles: ["actor", "unlisted-role"], skills: ["unlisted-skill"], headline: "h", slug: "s" };
  assert.deepEqual(billingBlock(profile, { actor: "Actor" }), ["Actor", "Pune", "Marathi"]);
});

test("media opens only under the same conditions the function enforces", () => {
  const verified = { verified: true, owner: false, moderator: false };
  assert.equal(canOpenMedia({ ...verified, itemStatus: "approved", profileVisibility: "public" }), true);
  assert.equal(canOpenMedia({ ...verified, itemStatus: "pending", profileVisibility: "public" }), false);
  assert.equal(canOpenMedia({ ...verified, itemStatus: "approved", profileVisibility: "private" }), false);
  assert.equal(canOpenMedia({ verified: false, owner: false, moderator: false, itemStatus: "approved", profileVisibility: "public" }), false);
  assert.equal(canOpenMedia({ verified: true, owner: true, moderator: false, itemStatus: "pending", profileVisibility: "private" }), true);
  assert.equal(canOpenMedia({ verified: true, owner: false, moderator: true, itemStatus: "hidden", profileVisibility: "private" }), true);
});

test("the sample rail shows one frame of each kind, all of them layout-only", () => {
  assert.deepEqual(SAMPLE_FRAMES.map((entry) => entry.frame), ["reel", "still", "read"]);
  assert.ok(SAMPLE_FRAMES.every((entry) => entry.title.trim().length > 2));
});

test("every frame kind has the box and eyebrow the rail renders it in", () => {
  for (const kind of ["reel", "still", "read"]) {
    const face = faceFor(kind);
    assert.match(face.aspect, /^aspect-/);
    assert.ok(face.eyebrow.length > 1, kind);
  }
  assert.equal(faceFor("reel").aspect, frameFor(item({ kind: "video", storagePath: "a/b.mp4" })).aspect);
});

test("the landing sample is labelled so it cannot be read as a real member", () => {
  assert.match(SAMPLE_SHEET_LABEL, /sample/i);
  assert.match(SAMPLE_SHEET_LABEL, /not a real member|not a real profile/i);
});

// The face a card shows used to be decided inline in the component, and one of its branches was wrong: a
// sample whose work lives at an external link has no file to sign, yet it rendered "Loading the sample…"
// forever. These cases pin the state machine the component now reads.
test("a sample with no file attached is reported as missing, never as loading", () => {
  assert.equal(faceState({ canOpen: true, hasFile: false, failed: false, mediaKind: null }), "missing");
});

test("the face waits for the signature only while a file is actually being signed", () => {
  assert.equal(faceState({ canOpen: true, hasFile: true, failed: false, mediaKind: null }), "loading");
  assert.equal(faceState({ canOpen: true, hasFile: true, failed: false, mediaKind: "image" }), "image");
  assert.equal(faceState({ canOpen: true, hasFile: true, failed: false, mediaKind: "video" }), "video");
  assert.equal(faceState({ canOpen: true, hasFile: true, failed: false, mediaKind: "pdf" }), "document");
  assert.equal(faceState({ canOpen: true, hasFile: true, failed: false, mediaKind: "file" }), "document");
});

test("a viewer who may not open the file gets the locked face whatever the media says", () => {
  for (const mediaKind of [null, "image", "video", "pdf"]) {
    assert.equal(faceState({ canOpen: false, hasFile: true, failed: false, mediaKind }), "locked");
  }
});

test("a signature that came back failed is an error, not a still that never arrives", () => {
  assert.equal(faceState({ canOpen: true, hasFile: true, failed: true, mediaKind: null }), "error");
});

test("the one-sheet opens with the first approved still in rail order", () => {
  const items = [
    item({ id: "a", kind: "link", storagePath: null }),
    item({ id: "b", kind: "video", storagePath: "u/b.mp4" }),
    item({ id: "c", kind: "image", storagePath: "u/c.jpg" }),
    item({ id: "d", kind: "image", storagePath: "u/d.jpg" }),
  ];
  assert.equal(keyArtFor(items)?.id, "c");
});

test("the one-sheet falls back to the poster face when no approved still exists", () => {
  assert.equal(keyArtFor([]), null);
  assert.equal(keyArtFor([item({ kind: "link" })]), null);
  assert.equal(keyArtFor([item({ kind: "image", storagePath: null })]), null);
  assert.equal(keyArtFor([item({ kind: "image", storagePath: "u/x.jpg", moderationStatus: "pending" })]), null);
  assert.equal(keyArtFor([item({ kind: "image", storagePath: "u/x.jpg", moderationStatus: "hidden" })]), null);
});

// The board signs one batch rather than one request per card: media.signDownload is capped at 30 a minute,
// so 50 cards would spend the viewer's whole allowance and then show black slabs.
test("the board asks for one preview per distinct key art, in board order", () => {
  const profiles = [
    { id: "a", previewPath: "u/1.png" },
    { id: "b", previewPath: "u/2.png" },
    { id: "c", previewPath: "u/1.png" },
    { id: "d", previewPath: null },
    { id: "e" },
    { id: "f", previewPath: "  " },
  ];
  assert.deepEqual(previewPathsFor(profiles), ["u/1.png", "u/2.png"]);
});

test("the batch stays inside the size the signing action accepts", () => {
  const profiles = Array.from({ length: 60 }, (_, index) => ({ id: `p${index}`, previewPath: `u/${index}.png` }));
  const paths = previewPathsFor(profiles);
  assert.equal(paths.length, 25);
  assert.equal(paths[0], "u/0.png");
  assert.equal(paths[24], "u/24.png");
});

