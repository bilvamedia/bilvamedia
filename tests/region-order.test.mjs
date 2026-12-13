import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { handler } = await vite.ssrLoadModule("/functions/handler.ts");
after(async () => vite.close());

const iso = (daysAgo) => new Date(Date.now() - daysAgo * 864e5).toISOString();
const escapeXml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/* The Indian wires file far more copy than the foreign ones, and every Indian row here is older than every foreign
   row. So the ordering on the board can only come from priority, and the world block can only appear if the Indian
   lead is held to a block rather than allowed to fill the pool. */
const rows = (feed, count, daysAgo) =>
  Array.from({ length: count }, (_, i) => [
    `${feed} desk story ${i + 1}`,
    `A release and casting note filed by the ${feed} desk.`,
    iso(daysAgo),
    `https://example.test/${feed}-${i + 1}`,
  ]);

const DESKS = {
  "https://variety.com/feed/": rows("Variety", 2, 0),
  "https://deadline.com/feed/": rows("Deadline", 1, 1),
  "https://indianexpress.com/section/entertainment/bollywood/feed/": rows("IE Bollywood", 12, 4),
  "https://123telugu.com/feed/": rows("123Telugu", 20, 3),
};

function rss(items) {
  const body = items
    .map(([title, summary, date, url]) => `<item><title>${escapeXml(title)}</title><link>${escapeXml(url)}</link><pubDate>${date}</pubDate><description><![CDATA[${summary}]]></description></item>`)
    .join("");
  return `<?xml version="1.0"?><rss version="2.0"><channel>${body}</channel></rss>`;
}

const original = globalThis.fetch;
globalThis.fetch = async (input) => new Response(rss(DESKS[String(input)] ?? []));
after(() => {
  globalThis.fetch = original;
});

const GRID_WINDOW = 24;
const LEAD = 16;

test("Indian copy leads the news desk and the rest of the world follows behind it", async () => {
  const payload = await (await handler(new Request("https://takeok.test/functions/v1/app?action=news&industry=all"))).json();
  const items = payload.items ?? [];
  const bands = items.map((item) => (item.region === "India" ? "IN" : "WW"));
  const where = `${bands.join("")} :: ${items.map((i) => `${i.region}:${i.title}`).join(" | ")}`;
  const firstForeign = bands.indexOf("WW");
  const newestFirst = (rows) => rows.map((i) => Date.parse(i.publishedAt)).every((t, i, all) => i === 0 || all[i - 1] >= t);
  const indian = items.filter((item) => item.region === "India");
  const foreign = items.filter((item) => item.region !== "India");

  assert.equal(items.length, 35, `reordering must not drop filed stories: ${where}`);
  assert.deepEqual(bands.slice(0, LEAD), Array(LEAD).fill("IN"), `the lead block is Indian copy: ${where}`);
  assert.ok(firstForeign >= LEAD, `foreign copy follows the Indian lead instead of beating it: ${where}`);
  assert.ok(firstForeign < GRID_WINDOW, `the world block stays on the board a reader actually sees: ${where}`);
  assert.ok(newestFirst(indian), `the Indian block stays newest-first among itself: ${where}`);
  assert.ok(newestFirst(foreign), `the world block stays newest-first: ${where}`);
});

test("the OTT board leads with Indian releases even when foreign copy is fresher", async () => {
  const { OTT_FEEDS } = await vite.ssrLoadModule("/lib/ott.ts");
  const indian = OTT_FEEDS.filter((feed) => feed.region === "India").map((feed) => feed.name);
  const foreign = OTT_FEEDS.filter((feed) => feed.region !== "India").map((feed) => feed.name);
  assert.ok(indian.length && foreign.length, "the desk needs both Indian and foreign wires for this to mean anything");
  globalThis.fetch = async (input) => {
    const url = String(input);
    const feed = OTT_FEEDS.find((row) => row.url === url);
    if (!feed) return new Response(rss([]));
    // The Indian desks file six days ago, the foreign desk files today.
    const age = feed.region === "India" ? 6 : 0;
    return new Response(
      rss(
        Array.from({ length: 3 }, (_, i) => [
          `${feed.name} drop ${i + 1}: Panchayat Season 5 release date announced on Netflix`,
          "A premiere with a date attached.",
          iso(age),
          `https://example.test/${feed.name.replace(/\s+/g, "")}-${i + 1}`,
        ]),
      ),
    );
  };
  const payload = await (await handler(new Request("https://takeok.test/functions/v1/app?action=ott"))).json();
  const at = payload.items.map((item) => item.source);
  const lastIndian = Math.max(...at.map((name, i) => (indian.includes(name) ? i : -1)));
  const firstForeign = at.findIndex((name) => foreign.includes(name));
  assert.ok(lastIndian < firstForeign, `Indian desks must clear the foreign desk first: ${at.join(" | ")}`);
});
