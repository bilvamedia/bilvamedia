import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { Children, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { VideoCard, VideoEmbed, VideoPlayer, VideoRow } = await vite.ssrLoadModule("/components/bits.tsx");
after(async () => vite.close());

const video = {
  id: "yt:abcDEF12345",
  videoId: "abcDEF12345",
  title: "Project Alpha | Official Trailer",
  url: "https://www.youtube.com/watch?v=abcDEF12345",
  thumbnail: "https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg",
  channelName: "Official Studio",
  kind: "trailers",
  region: "India",
  publishedAt: "2026-11-25T00:00:00.000Z",
  views: 1000,
  ratingCount: 0,
};

test("inline player uses a titled privacy-enhanced YouTube embed", () => {
  const html = renderToStaticMarkup(createElement(VideoEmbed, { video }));
  assert.match(html, /src="https:\/\/www\.youtube-nocookie\.com\/embed\/abcDEF12345\?autoplay=1&amp;playsinline=1&amp;rel=0"/);
  assert.match(html, /title="Project Alpha \| Official Trailer"/);
  assert.match(html, /allowFullScreen=""/i);
  assert.match(html, /loading="lazy"/);
});

test("the play click starts the clip instead of asking for a second play button", () => {
  const src = /src="([^"]+)"/.exec(renderToStaticMarkup(createElement(VideoEmbed, { video })))?.[1] ?? "";
  assert.match(src, /autoplay=1/, "the reader already pressed play, so the clip has to begin");
  assert.match(src, /playsinline=1/, "iOS keeps the clip inside the page rather than hijacking fullscreen");
});

test("the opened player is a focus target so the page can bring it into view", () => {
  const html = renderToStaticMarkup(createElement(VideoPlayer, { video, onClose: () => {} }));
  assert.match(html, /<section[^>]*tabindex="-1"/, "the player must be reachable for keyboard and scroll handoff");
});

test("inline player rejects malformed video IDs", () => {
  const html = renderToStaticMarkup(createElement(VideoEmbed, { video: { ...video, videoId: "../bad?id=1" } }));
  assert.doesNotMatch(html, /<iframe/);
});

function findElement(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  for (const child of Children.toArray(node.props?.children)) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return null;
}

test("video row offers an inline-play action without replacing its YouTube link", () => {
  let selected;
  const tree = VideoRow({ video, rank: 1, maxViews: 2000, onSelect: (next) => { selected = next; } });
  const button = findElement(tree, (node) => node.type === "button" && node.props["aria-label"] === `Play ${video.title} inline`);
  assert.ok(button, "an accessible inline-play button is present");
  button.props.onClick();
  assert.equal(selected, video);

  const html = renderToStaticMarkup(tree);
  assert.match(html, /href="https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345"/);
  assert.match(html, /target="_blank"/);
});

test("video row exposes its selected state to assistive technology", () => {
  const html = renderToStaticMarkup(createElement(VideoRow, { video, rank: 1, maxViews: 2000, selected: true, onSelect: () => {} }));
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, />Playing</);
});

test("video cards keep the publisher link and offer separate inline playback", () => {
  let selected;
  const tree = VideoCard({ video, onSelect: (next) => { selected = next; } });
  const button = findElement(tree, (node) => node.type === "button" && node.props["aria-label"] === `Play ${video.title} inline`);
  assert.ok(button, "an accessible inline-play button is present");
  button.props.onClick();
  assert.equal(selected, video);
  const html = renderToStaticMarkup(tree);
  assert.match(html, /href="https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345"/);
});

test("selected player presents one titled embed with a close action", () => {
  assert.equal(typeof VideoPlayer, "function");
  const html = renderToStaticMarkup(createElement(VideoPlayer, { video, onClose: () => {} }));
  assert.match(html, /<iframe/);
  assert.match(html, /title="Project Alpha \| Official Trailer"/);
  assert.match(html, /href="https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345"/);
  assert.match(html, /<button type="button"[^>]*aria-label="Close inline player"/, "a close control is offered");
  assert.equal((html.match(/<iframe/g) ?? []).length, 1, "exactly one player is mounted");
});

/* A phone shows the clip only if the title block above it stays short. These guard the layout contract; the
   real proof that the clip lands on screen is the browser evidence in the task folder. */
test("a long title keeps the full width instead of squeezing beside the actions", () => {
  const long = { ...video, title: "Best Of Superstar Rajinikanth | Jailer 2, Sivaji, Kaala, 2.0, Mullum Malarum | Prime Video India" };
  const html = renderToStaticMarkup(createElement(VideoPlayer, { video: long, onClose: () => {} }));
  const headerClass = /<header[^>]*class="([^"]*)"/.exec(html)?.[1] ?? "";
  assert.match(headerClass, /\bflex-col\b/, "stacked at phone width so the title wraps over 4 lines, not 13");
  assert.match(headerClass, /\bsm:flex-row\b/, "wide screens still print the actions beside the title");
});

test("scrolled-to content is given the sticky masthead clearance", () => {
  const css = readFileSync(new URL("../src/globals.css", import.meta.url), "utf8");
  assert.match(css, /scroll-padding-top:\s*var\(--site-header-h/, "scrollIntoView has to stop below the pinned header");
});
