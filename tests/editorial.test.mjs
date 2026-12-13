import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { handler } = await vite.ssrLoadModule("/functions/handler.ts");
const { loadNews, loadWire, loadYouTube } = await vite.ssrLoadModule("/lib/api.ts");
const { SNAPSHOT } = await vite.ssrLoadModule("/data/snapshot.ts");
after(async () => vite.close());

const endpoint = "https://takeok.test/functions/v1/app";
const published = new Date().toISOString();
const escapeXml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const safeStories = [
  ["Official trailer: Project Alpha", "The new cinema trailer arrives with a 16:9 crop.", "https://example.com/alpha-trailer", "https://images.test/alpha-trailer.jpg"],
  ["Project Alpha poster unveiled", "The filmmakers released the theatrical poster today.", "https://example.com/alpha-poster", "https://images.test/alpha-poster.jpg"],
  ["Project Alpha movie review", "A careful review of the performances, music and final act.", "https://example.com/alpha-review", "https://images.test/review-photo.jpg"],
  ["Actress wins award for independent film", "The jury praised her performance at the festival.", "https://example.com/award", "https://images.test/award-photo.jpg"],
  ["Project Alpha to stream on Netflix", "The forthcoming film gets a digital premiere next month.", "https://example.com/alpha-ott", "https://images.test/ott-photo.jpg"],
  ["Actress passes away at 72", "The industry remembers her decades of work.", "https://example.com/obituary", "https://images.test/obituary-photo.jpg"],
];

const unsafeStories = [
  ["Actress hot gallery from latest photoshoot", "See the glamorous actress photos.", "https://gallery.example.com/actress-gallery"],
  ["Actress semi-nude photoshoot", "The actress appears in lingerie in the new photos.", "https://example.com/semi-nude"],
  ["Actor dies in road accident", "The actor died after a collision on the highway.", "https://example.com/accident"],
  ["Producer arrested in drug case", "Police arrested the producer in a narcotics investigation.", "https://example.com/arrest"],
  ["Actor hospitalised after heart attack", "The actor is in hospital after a medical emergency.", "https://example.com/hospital"],
  ["Film banned after religious protests", "The film faces a ban over communal protests.", "https://example.com/ban"],
  ["New item song with sexy dance", "The intimate item song has gone viral.", "https://example.com/item-song"],
  ["Twenty killed in theatre stampede", "A crowd crush caused multiple deaths.", "https://example.com/stampede"],
  ["Project Alpha actress hot gallery on Netflix", "The actress photoshoot gallery is now streaming.", "https://example.com/ott-gallery"],
  ["Project Alpha movie review: sexy item song and hospital drama", "A review focused on intimate scenes and a health scare.", "https://example.com/unsafe-review"],
  ["Actress spotted with family at the airport", "The actor arrived with relatives.", "https://example.com/actress-spotted"],
  ["Actor's street-style candids outside a cafe", "The star was seen on an outing.", "https://example.com/actor-candids"],
  ["Actor opens up about anxiety and panic attacks", "A personal account of mental-health distress.", "https://example.com/actor-anxiety"],
  ["Project Alpha review: disturbing climax and graphic violence", "The violent final act is intense and gory.", "https://example.com/disturbing-review"],
  ["Pic Talk: Allu Arjun and family celebrate a birthday", "A special family picture from the celebration.", "https://example.com/family-picture"],
  ["Public Reaction On Nasha Mukt Bharat Walk in Hyderabad", "People joined the public awareness walk.", "https://example.com/political-walk"],
["Video: NEWS SCAN: Well Done, Nara Lokesh! Girl Rescued Safely", "A local public-service update.", "https://example.com/political-news-scan"],
  ["Star heroine faces brutal trolling over her dialogue delivery", "The actor received abusive comments online.", "https://example.com/trolling"],
];

function rssItem([title, summary, url, image = ""]) {
  return `<item><title>${escapeXml(title)}</title><link>${escapeXml(url)}</link><pubDate>${published}</pubDate><description><![CDATA[${summary}]]></description>${image ? `<enclosure url="${escapeXml(image)}" type="image/jpeg" />` : ""}</item>`;
}

function rss(items) {
  return `<?xml version="1.0"?><rss version="2.0"><channel>${items.map(rssItem).join("")}</channel></rss>`;
}

function withFetch(implementation, run) {
  const original = globalThis.fetch;
  globalThis.fetch = implementation;
  return Promise.resolve()
    .then(run)
    .finally(() => { globalThis.fetch = original; });
}

async function request(action, extra = "") {
  const response = await handler(new Request(`${endpoint}?action=${action}${extra}`));
  return { response, payload: await response.json() };
}

test("news parser removes gallery, adult, crime and distress copy while keeping cinema coverage", async () => {
  const xml = rss([...safeStories, ...unsafeStories]);
  const { response, payload } = await withFetch(async () => new Response(xml), () => request("news", "&industry=telugu"));
  assert.equal(response.status, 200);
  assert.deepEqual(payload.items.map((item) => item.title), safeStories.map(([title]) => title));
});

test("news images follow the story's safety, not whether the headline says trailer", async () => {
  const xml = rss(safeStories);
  const { payload } = await withFetch(async () => new Response(xml), () => request("news", "&industry=bollywood"));
  const images = Object.fromEntries(payload.items.map((item) => [item.title, item.image]));
  assert.equal(images["Official trailer: Project Alpha"], "https://images.test/alpha-trailer.jpg");
  assert.equal(images["Project Alpha poster unveiled"], "https://images.test/alpha-poster.jpg");
  assert.equal(images["Project Alpha movie review"], "https://images.test/review-photo.jpg");
  assert.equal(images["Actress wins award for independent film"], "https://images.test/award-photo.jpg");
});

test("a gallery-hosted image is stripped even when the headline itself is safe", async () => {
  const xml = rss([
    ["Project Alpha director on the craft of the final act", "A conversation about editing, sound and the last twenty minutes.", "https://example.com/craft", "https://gallery.example.com/alpha-craft.jpg"],
    ["Project Alpha music launch", "The album dropped with a live concert.", "https://example.com/music", "https://images.test/alpha-photoshoot-portrait.jpg"],
  ]);
  const { payload } = await withFetch(async () => new Response(xml), () => request("news", "&industry=hollywood"));
  assert.deepEqual(payload.items.map((item) => item.title), [
    "Project Alpha director on the craft of the final act",
    "Project Alpha music launch",
  ]);
  assert.deepEqual(payload.items.map((item) => item.image), ["", ""]);
});

test("OTT and review wires inherit the safe news policy", async () => {
  const xml = rss([...safeStories, ...unsafeStories]);
  await withFetch(async () => new Response(xml), async () => {
    const ott = await request("ott");
    const reviews = await request("reviews");
    assert.equal(ott.response.status, 200);
    assert.equal(reviews.response.status, 200);
    assert.ok(ott.payload.items.some((item) => item.title === "Project Alpha to stream on Netflix"));
    assert.ok(reviews.payload.items.some((item) => item.title === "Project Alpha movie review"));
    for (const payload of [ott.payload, reviews.payload]) {
      for (const item of payload.items) assert.ok(!unsafeStories.some(([title]) => item.title === title));
    }
  });
});

const safeVideos = [
  ["alphaTrail01", "Project Alpha | Official Trailer", "Watch the official cinema trailer."],
  ["alphaReview1", "Project Alpha movie review", "A spoiler-free review and box-office analysis."],
  ["alphaPoster1", "Project Alpha poster breakdown", "Theatrical poster design analysis."],
  ["alphaAwards", "Actress wins award for independent film", "Festival coverage."],
  ["alphaOtt001", "Project Alpha coming to Netflix", "Forthcoming OTT release coverage."],
];

const unsafeVideos = [
  ["actressGal1", "Actress hot photos gallery", "Glamorous actress photos from the latest shoot."],
  ["actressNude", "Actress semi-nude photoshoot", "Lingerie and cleavage photos."],
  ["actorAccide", "Actor dies in road accident", "The actor died after a collision."],
  ["producerDrug", "Producer arrested in drug case", "Police and narcotics news."],
  ["actorHealth", "Actor hospitalised after heart attack", "The actor is in hospital."],
  ["filmProtest", "Film banned after religious protests", "Communal protest coverage."],
  ["itemSongHot", "Sexy item song video", "Intimate dance sequence."],
  ["actressSpot", "Actress spotted at the airport", "The actor arrived with relatives."],
  ["actorCandid", "Actor candids outside a cafe", "The star was seen on an outing."],
  ["reviewPanic", "Project Alpha review: disturbing violence", "A gory climax and intense panic."],
];

function channelEntry([videoId, title, description, at]) {
  return `<entry><yt:videoId>${videoId}</yt:videoId><media:title>${escapeXml(title)}</media:title><media:description><![CDATA[${description}]]></media:description><link rel="alternate" href="https://www.youtube.com/watch?v=${videoId}" /><media:statistics views="1000" /><media:thumbnail url="https://i.ytimg.com/vi/${videoId}/hqdefault.jpg" /><published>${at ?? published}</published></entry>`;
}

function channelFeed(entries) {
  return `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xmlschemas/atom/yt"><entry>${entries.map(channelEntry).join("")}</entry></feed>`;
}

test("trailer desk drops unrelated uploads from official channels", async () => {
  const xml = channelFeed([
    ["alphaTrail01", "Project Alpha | Official Trailer", "Watch the official cinema trailer."],
    ["unrelated01", "refreshing soda", "Food and subscribe shorts."],
  ]);
  const { payload } = await withFetch(async () => new Response(xml), () => request("youtube", "&kind=trailers"));
  assert.deepEqual(payload.videos.map((video) => video.title), ["Project Alpha | Official Trailer"]);
});

test("a channel row carries the newest upload, not the oldest one in the feed", async () => {
  const xml = channelFeed([
    ["alphaSong01", "Project Alpha | Full Song", "The melody runs under the credits.", "2026-11-01T10:00:00.000Z"],
    ["alphaSong02", "Project Alpha | Title Track", "The single that opens the film.", "2026-12-10T10:00:00.000Z"],
  ]);
  const { payload } = await withFetch(async () => new Response(xml), () => request("youtube", "&kind=songs"));
  const row = payload.channels.find((channel) => channel.name === "T-Series");
  assert.ok(row, "the music desk reads the fixture channels");
  assert.equal(row.latestAt, "2026-12-10T10:00:00.000Z");
});

test("YouTube parser keeps safe videos and drops photo-bait, adult, crime and distress videos", async () => {
  const xml = channelFeed([...safeVideos, ...unsafeVideos]);
  const { payload } = await withFetch(async () => new Response(xml), () => request("youtube", "&kind=all"));
  assert.deepEqual(payload.videos.map((video) => video.title), safeVideos.map(([, title]) => title));
});

test("snapshot fallback applies the same safe editorial policy to news", async () => {
  const result = await withFetch(async () => { throw new Error("offline"); }, () => loadNews("all"));
  assert.equal(result.meta.snapshot, true);
  assert.ok(result.items.length > 0);
  assert.ok(!result.items.some((item) => /\b(?:gallery|latest photos|new photos|glamorous|sexy|accident|arrested|hospitalised|stampede|spotted|candids?|paparazzi|anxiety|panic|gory|graphic violence)\b/i.test(`${item.title} ${item.summary}`)));
  assert.ok(result.items.every((item) => !item.image || !/(?:gallery|galleries|slidesh?|photoshoot|photo-|paparazzi)/i.test(item.image)));
});

test("snapshot fallback applies the same safe editorial policy to OTT and reviews", async () => {
  await withFetch(async () => { throw new Error("offline"); }, async () => {
    for (const kind of ["ott", "reviews"]) {
      const result = await loadWire(kind);
      assert.equal(result.meta.snapshot, true);
      assert.ok(result.items.length > 0);
      assert.ok(!result.items.some((item) => /\b(?:gallery|latest photos|new photos|glamorous|sexy|accident|arrested|hospitalised|stampede|spotted|candids?|paparazzi|anxiety|panic|gory|graphic violence)\b/i.test(`${item.title} ${item.summary}`)));
    }
  });
});

test("snapshot fallback keeps playable trailer and OTT desks", async () => {
  await withFetch(async () => { throw new Error("offline"); }, async () => {
    for (const kind of ["trailers", "ott"]) {
      const result = await loadYouTube(kind);
      assert.equal(result.meta.snapshot, true);
      assert.equal(result.meta.capturedAt, SNAPSHOT.videoCapturedAt);
      assert.ok(result.videos.length > 0, `${kind} fallback videos are available`);
      assert.ok(result.channels.length > 0, `${kind} fallback channels are available`);
      assert.ok(result.channels.every((channel) => channel.kind === kind));
      assert.ok(result.videos.every((video) => video.kind === kind && /^[A-Za-z0-9_-]{11}$/.test(video.videoId)));
    }
  });
});

test("trailer desk reads verified official film-channel feeds", async () => {
  const xml = channelFeed(safeVideos);
  const { response, payload } = await withFetch(async () => new Response(xml), () => request("youtube", "&kind=trailers"));
  assert.equal(response.status, 200);
  assert.ok(payload.channels.length >= 6);
  assert.ok(payload.channels.every((channel) => channel.kind === "trailers"));
  assert.ok(payload.channels.some((channel) => channel.name === "Mythri Movie Makers"));
  assert.ok(payload.channels.some((channel) => channel.name === "YRF"));
});

test("client rejects unrelated videos from a stale trailer endpoint", async () => {
  const rows = [
    { videoId: "alphaTrail01", title: "Project Alpha | Official Trailer", kind: "trailers" },
    { videoId: "unrelated01", title: "refreshing soda", kind: "trailers" },
  ];
  const result = await withFetch(async () => Response.json({ ok: true, generatedAt: published, videos: rows, channels: [] }), () => loadYouTube("trailers"));
  assert.deepEqual(result.videos.map((video) => video.title), ["Project Alpha | Official Trailer"]);
});

test("OTT desk reads verified Netflix and Prime Video feeds", async () => {
  const xml = channelFeed(safeVideos);
  const { response, payload } = await withFetch(async () => new Response(xml), () => request("youtube", "&kind=ott"));
  assert.equal(response.status, 200);
  assert.deepEqual(payload.channels.map((channel) => channel.name).sort(), ["Netflix India", "Prime Video India"]);
  assert.ok(payload.channels.every((channel) => channel.kind === "ott"));
});

test("client rejects unsafe videos even if a stale endpoint returns them", async () => {
  const rows = [...safeVideos, ...unsafeVideos].map(([videoId, title, description], index) => ({
    videoId,
    title,
    summary: description,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    channelName: "Test Desk",
    kind: "reviews",
    region: "Global",
    publishedAt: published,
    views: 1000 + index,
    ratingCount: 0,
  }));
  const result = await withFetch(async () => Response.json({ ok: true, generatedAt: published, videos: rows, channels: [] }), () => loadYouTube("all"));
  assert.deepEqual(result.videos.map((video) => video.title), safeVideos.map(([, title]) => title));
});

test("filed numbers lead the verdict list and unscored reviews keep their newest-first order", async () => {
  const { rankVerdicts } = await vite.ssrLoadModule("/lib/format.ts");
  const rows = [
    { id: "a", score: 0 },
    { id: "b", score: 3.5 },
    { id: "c" },
    { id: "d", score: 2 },
  ];
  assert.deepEqual(rankVerdicts(rows).map((row) => row.id), ["b", "d", "a", "c"]);
  assert.deepEqual(rows.map((row) => row.id), ["a", "b", "c", "d"], "the caller's order is left intact");
});
