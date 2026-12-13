import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { isOttMovement, detectPlatform, OTT_FEEDS, PER_SOURCE_ROWS } = await vite.ssrLoadModule("/lib/ott.ts");
const { handler } = await vite.ssrLoadModule("/functions/handler.ts");
after(async () => vite.close());

const endpoint = "https://takeok.test/functions/v1/app";
const published = new Date().toISOString();
const escapeXml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Headlines copied from the wires during the /ott investigation, so the rule is judged on real copy.
const movement = [
  "Ramayana to drop extended version on JioHotstar on December 17",
  "Yami Gautam's Nayyi Navelli arrives on OTT: Here's when and where to watch",
  "No franchise in India's top 10 web series of 2026, Pritam and Pedro tops Ormax list",
  "Stream It Or Skip It: 'Practical Magic 2' on HBO Max, reuniting Sandra Bullock",
  "Panchayat Season 5 release date announced: Banrakas takes over Phulera on Dec 3",
  "Actress's next film gets a digital premiere on Sun NXT this Friday",
  "What to watch on OTT this week: Drishyam 3, Hanumans",
];
/* Season numbers alone are not release news on a wire that also covers anime episode recaps and gaming
   battle passes, so these need a streaming desk behind them before the board takes them. */
const deskOnlyMovement = [
  "Reacher Season 4: Alan Ritchson returns in a fast and furious series",
  "Panchayat Season 5 trailer: Tables turn in Phulera",
];
const notMovement = [
  "Centre warns Netflix over Pakistani content amid row over Fawad Khan series",
  "Pakistan urges Netflix to suspend Indian content over Jo Bachay Hain Sang Samait Lo row",
  "Indian cine body responds to Pak actor after she criticises Netflix show ban",
  "'Bad Day' cast: Meet Jessica Belkin, Rhenzy Feliz and Ayden Mayeri",
  "Lee Jung Jae in talks to make a special appearance in Solo Leveling",
  "Dhurandhar crosses Rs 500 cr at the box office",
];

test("release language naming a service belongs on the OTT board", () => {
  for (const headline of movement) assert.equal(isOttMovement(headline), true, headline);
});

test("a bare service mention with no release news stays off the movement board", () => {
  for (const headline of notMovement) assert.equal(isOttMovement(headline), false, headline);
});

test("each streaming desk the board names is the desk it files under", () => {
  assert.equal(detectPlatform("now streaming on HBO Max"), "HBO Max");
  assert.equal(detectPlatform("Paramount+ renews the series"), "Paramount+");
  assert.equal(detectPlatform("arriving on Apple TV+ in March"), "Apple TV+");
  assert.equal(detectPlatform("Jio Hotstar drops the teaser"), "JioHotstar");
  assert.equal(detectPlatform("Disney+ Hotstar original heads to screens"), "Disney+ Hotstar");
  assert.equal(detectPlatform("a Telugu film on Aha this week"), "Aha");
  assert.equal(detectPlatform("the docuseries is now streaming on Apple TV!"), "Apple TV+");
  assert.equal(detectPlatform("a theatrical release next month"), "Unlisted");
});

test("a series called Panchayat is streaming copy, local-body polls stay political", async () => {
  const xml = rss([
    ["Panchayat Season 5 release date announced on Netflix", "The Amazon Prime series returns to Phulera.", "https://example.test/season5"],
    ["Panchayat samiti voting begins across the district", "Officials set up booths for the local body polls.", "https://example.test/polls"],
  ]);
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(xml);
  try {
    const payload = await (await handler(new Request(`${endpoint}?action=news&industry=telugu`))).json();
    const titles = payload.items.map((item) => item.title);
    assert.ok(titles.includes("Panchayat Season 5 release date announced on Netflix"), "the show must not be filtered as politics");
    assert.equal(titles.includes("Panchayat samiti voting begins across the district"), false, "local-body elections stay off the board");
  } finally {
    globalThis.fetch = original;
  }
});

test("a bare season number is not streaming news on a general film wire", () => {
  const pool = [
    "The Apothecary Diaries Season 3 ‒ Episode 59 Who is more dangerous, Jinshi or a lion?",
    "Jamie Newton Dies: 'Survivor: Guatemala' Contestant Was 45 Jamie Newton, who fans know from Season 11",
    "Guilty Gear -Strive- Game Reveals Ragna the Bloodedge Character launches as part of season 5 pass",
    "Bigg Boss Bangla Season 3 Winner is Rajveer Dey, runner-up announced",
    "\"Good Partner 2\" Soars To Its Highest Ratings Yet SBS's drama continues to gain new viewers",
  ];
  for (const headline of pool) assert.equal(isOttMovement(headline), false, headline);
});

test("a release desk keeps its season copy even when the headline names no service", () => {
  for (const headline of deskOnlyMovement) {
    assert.equal(isOttMovement(headline, true), true, headline);
    assert.equal(isOttMovement(headline), false, `${headline} needs the desk behind it`);
  }
});

test("a general wire still counts when it names a service with a release", () => {
  assert.equal(isOttMovement("Netflix Streams Grotesqqque Anime Film Worldwide English-subbed trailer streamed"), true);
  assert.equal(isOttMovement("Painter sequel pitched ahead of Hulu debut The film goes to streaming next month"), true);
});

test("the OTT board reads its own release desks, not only the general news pool", async () => {
  assert.ok(OTT_FEEDS.length >= 2, "the desk needs dedicated streaming wires");
  const newsStory = (n) => [`News pool story ${n}`, "A film story about the theatrical run and its music.", `https://example.test/news-${n}`];
  const news = rss([
    newsStory(1),
    newsStory(2),
    ["Ramayana to drop extended version on JioHotstar", "The extended cut goes to screens.", "https://example.test/r"],
    ["The Apothecary Diaries Season 3 ‒ Episode 59", "Who is more dangerous, Jinshi or a lion?", "https://example.test/recap"],
    ["Reacher Season 4: Alan Ritchson returns in a fast and furious series", "Deadline runs the casting note with no date.", "https://example.test/returns"],
  ]);
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    const desk = OTT_FEEDS.find((feed) => url === feed.url);
    if (desk) return new Response(rss(deskItems(desk.name, desk.name === OTT_FEEDS[0].name ? 20 : 4)));
    return new Response(news);
  };
  try {
    const payload = await (await handler(new Request(`${endpoint}?action=ott`))).json();
    const titles = payload.items.map((item) => item.title);
    const sources = [...new Set(payload.items.map((item) => item.source))];
    assert.ok(titles.some((title) => title.includes("Panchayat Season 5 release date")), "stream desk copy should reach the board");
    assert.equal(new Set(sources).size >= 2, true, `expected more than one desk, got ${sources.join(",")}`);
    for (const name of sources) {
      const count = payload.items.filter((item) => item.source === name).length;
      assert.ok(count <= PER_SOURCE_ROWS, `${name} filed ${count} rows, cap is ${PER_SOURCE_ROWS}`);
    }
    assert.ok(payload.items.every((item) => item.platform), "every row is filed under a platform bucket");
    assert.equal(payload.items.some((item) => item.title.includes("News pool story")), false, "non-OTT news must not leak in");
    assert.equal(titles.some((title) => title.includes("Season 5 trailer")), true, "a season trailer only counts because a release desk filed it");
    assert.equal(titles.includes("The Apothecary Diaries Season 3 ‒ Episode 59"), false, "a season recap from the general pool stays off the board");
    assert.equal(titles.includes("Reacher Season 4: Alan Ritchson returns in a fast and furious series"), false, "a season mention with no release language stays off a general wire");
  } finally {
    globalThis.fetch = original;
  }
});

function deskItems(desk, count) {
  return Array.from({ length: count }, (_, i) =>
    i % 2
      ? [`${desk} trailer ${i + 1}: Panchayat Season 5 trailer: Tables turn in Phulera`, `The cast talks about the new chapter.`, `https://${desk.toLowerCase().replace(/\s+/g, "")}.test/rel-${i + 1}`]
      : [
          `${desk} release ${i + 1}: Panchayat Season 5 release date announced on Netflix`,
          `A premiere filed by ${desk}.`,
          `https://${desk.toLowerCase().replace(/\s+/g, "")}.test/rel-${i + 1}`,
        ],
  );
}

function rss(items) {
  const body = items
    .map(([title, summary, url]) => `<item><title>${escapeXml(title)}</title><link>${escapeXml(url)}</link><pubDate>${published}</pubDate><description><![CDATA[${summary}]]></description></item>`)
    .join("");
  return `<?xml version="1.0"?><rss version="2.0"><channel>${body}</channel></rss>`;
}
