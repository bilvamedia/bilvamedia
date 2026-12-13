import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { Children, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const bits = await vite.ssrLoadModule("/components/bits.tsx");
const shell = await vite.ssrLoadModule("/components/shell.tsx");
after(async () => vite.close());

const { Panel, VideoCard, VideoRow } = bits;
const { SiteHeader } = shell;

const video = {
  id: "yt:abcDEF12345",
  videoId: "abcDEF12345",
  title: "Raabt Lambiyaan Si Judaiyaan 8K Video Song | Arijit Singh | Sushant Singh Rajput | Kriti Sanon",
  url: "https://www.youtube.com/watch?v=abcDEF12345",
  thumbnail: "https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg",
  channelName: "T-Series",
  kind: "songs",
  region: "India",
  publishedAt: "2026-11-29T00:00:00.000Z",
  views: 917000,
  ratingCount: 0,
};

function tokens(className = "") {
  return className.split(/\s+/);
}

function findElement(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  for (const child of Children.toArray(node.props?.children)) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return null;
}

test("ranked row puts the inline play control on the artwork", () => {
  let selected;
  const tree = VideoRow({ video, rank: 1, maxViews: 2000, onSelect: (next) => { selected = next; } });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /<button[^>]*aria-label="Play [^"]* inline"[^>]*>[\s\S]*?<img/, "the artwork itself is the play button");
  assert.doesNotMatch(html, /<a[^>]*href="https:\/\/www\.youtube\.com[^"]*"[^>]*>\s*<img/, "the artwork no longer leaves the site");
  const button = findElement(tree, (node) => node.type === "button" && node.props["aria-label"] === `Play ${video.title} inline`);
  button.props.onClick();
  assert.equal(selected, video);
});

test("ranked row keeps the headline as the publisher link and clamps it", () => {
  const html = renderToStaticMarkup(createElement(VideoRow, { video, rank: 1, maxViews: 2000, onSelect: () => {} }));
  const headline = (html.match(/<a\b[^>]*>/g) ?? []).find((tag) => tag.includes("clamp-two"));
  assert.ok(headline, "the title is clamped so it cannot run to eight lines");
  assert.ok(headline.includes("https://www.youtube.com/watch?v=abcDEF12345"), "and still links to the publisher");
  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noreferrer|noopener/);
});

test("ranked row hides the labelled play control below the small breakpoint", () => {
  const tree = VideoRow({ video, rank: 1, maxViews: 2000, onSelect: () => {} });
  const pill = findElement(tree, (node) => node.type === "button" && tokens(node.props.className).includes("pill"));
  assert.ok(pill, "the labelled play control is still offered on wider screens");
  const classes = tokens(pill.props.className);
  assert.ok(classes.includes("hidden"), "it is hidden on phones so the title keeps its width");
  assert.ok(classes.some((name) => name.startsWith("sm:inline")), "and returns from the small breakpoint up");
});

test("ranked row marks the top three positions differently from the rest", () => {
  const leader = renderToStaticMarkup(createElement(VideoRow, { video, rank: 1, maxViews: 2000 }));
  const also = renderToStaticMarkup(createElement(VideoRow, { video, rank: 9, maxViews: 2000 }));
  assert.notEqual(leader.indexOf("data-top"), -1, "rank 1 carries the top-three marker");
  assert.equal(also.indexOf("data-top"), -1, "a lower rank does not");
});

test("cards use the same artwork-plays rule as rows", () => {
  let selected;
  const tree = VideoCard({ video, onSelect: (next) => { selected = next; } });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /<button[^>]*aria-label="Play [^"]* inline"[^>]*>[\s\S]*?<img/);
  assert.match(html, /href="https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345"/, "the headline still links out");
  const button = findElement(tree, (node) => node.type === "button" && node.props["aria-label"] === `Play ${video.title} inline`);
  button.props.onClick();
  assert.equal(selected, video);
});

test("panel headers protect their title from the action", () => {
  const html = renderToStaticMarkup(
    createElement(
      Panel,
      { title: "Viral songs, right now", kicker: "ranked by views per day", action: createElement("a", { href: "/songs" }, "full board") },
      createElement("p", null, "rows"),
    ),
  );
  const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
  assert.match(header, /class="[^"]*min-w-0[^"]*"/, "the text block may shrink instead of pushing");
  assert.match(header, /class="[^"]*shrink-0[^"]*"/, "the action keeps its own width");
});

test("clamped title keeps a track that can shrink to zero", () => {
  const html = renderToStaticMarkup(createElement(VideoRow, { video, rank: 1, maxViews: 2000, onSelect: () => {} }));
  assert.ok(html.includes("grid-cols-[minmax(0,1fr)_auto]"), "the title track is pinned to a zero minimum");
  assert.doesNotMatch(html, /class="[^"]*clamp-two block/, "nothing overrides the clamp display");
});

test("section nav scrolls as one strip on phones and marks where you are", () => {
  const html = renderToStaticMarkup(createElement(SiteHeader, { route: "/songs" }));
  assert.match(html, /<nav[^>]*class="[^"]*nav-scroll[^"]*"/);
  assert.match(html, /<a[^>]*href="\/songs"[^>]*data-nav-active=""/, "the active section is tagged for the scroller");
  assert.match(html, /aria-current="page"/);
});

/* A strip that scrolls must not end on a half-read label: the fade is the cue
   that there is more to the right. */
test("every scrolling strip fades its edge instead of cutting a label", () => {
  const css = readFileSync("src/globals.css", "utf8");
  assert.match(css, /\.edge-fade\s*\{[^}]*mask-image/, "the fade is defined once, for any strip");
  const chips = renderToStaticMarkup(createElement(bits.FilterChips, { options: [{ id: "all", label: "All" }], value: "all", onChange: () => {} }));
  assert.match(chips, /class="[^"]*edge-fade[^"]*"/, "the industry chips carry the fade");
  const nav = renderToStaticMarkup(createElement(SiteHeader, { route: "/" }));
  assert.match(nav, /<nav[^>]*class="[^"]*edge-fade[^"]*"/, "the section nav carries the same fade");
});
