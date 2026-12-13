import assert from "node:assert/strict";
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
  assert.match(html, /src="https:\/\/www\.youtube-nocookie\.com\/embed\/abcDEF12345\?rel=0"/);
  assert.match(html, /title="Project Alpha \| Official Trailer"/);
  assert.match(html, /allowFullScreen=""/i);
  assert.match(html, /loading="lazy"/);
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
  let closed = false;
  const tree = VideoPlayer({ video, onClose: () => { closed = true; } });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /<iframe/);
  assert.match(html, /title="Project Alpha \| Official Trailer"/);
  assert.match(html, /href="https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345"/);
  const close = findElement(tree, (node) => node.type === "button" && node.props["aria-label"] === "Close inline player");
  assert.ok(close, "a close-player button is present");
  close.props.onClick();
  assert.equal(closed, true);
});
