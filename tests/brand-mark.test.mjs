import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Children, createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { BrandMark } = await vite.ssrLoadModule("/components/brand-mark.tsx");
const { LogoSting, StingPanel, shouldPlaySting } = await vite.ssrLoadModule("/components/logo-sting.tsx");
after(async () => vite.close());

const ids = (html) => [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
const refs = (html) => [...html.matchAll(/clip-path="url\(#([^)]+)\)"/g)].map((m) => m[1]);

test("house mark is inline svg carrying the sl-03 valley bulbs", () => {
  const html = renderToStaticMarkup(createElement(BrandMark, { className: "h-10 w-10" }));
  assert.match(html, /<svg/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /d="M26,34 H214 V168 Q190\.5,206/);
  for (const [cx, fill] of [["73", "#ff2e7e"], ["120", "#1e4dff"], ["167", "#ff5e13"]]) {
    assert.ok(html.includes(`cx="${cx}" cy="182" r="6" fill="${fill}"`), `bulb at ${cx} is present`);
  }
  assert.equal((html.match(/class="[^"]*mk-lamp[^"]*"/g) ?? []).length, 3);
});

test("the lamps carry the stagger index the beat is built from", () => {
  const html = renderToStaticMarkup(createElement(BrandMark, {}));
  assert.deepEqual([...html.matchAll(/class="mk-lamp" style="--i:(\d)"/g)].map((m) => m[1]), ["0", "1", "2"]);
});

test("resting markup is the shipped mark, so the beat only borrows the lamps", () => {
  const html = renderToStaticMarkup(createElement(BrandMark, {}));
  assert.doesNotMatch(html, /class="[^"]*mk-lamp[^"]*"[^>]*opacity="0"/);
  assert.equal((html.match(/class="[^"]*mk-(glow|halo)[^"]*"[^>]*opacity="0"/g) ?? []).length, 6);
});

test("two marks on one page get disjoint clip ids that all resolve", () => {
  const html = renderToStaticMarkup(createElement(Fragment, null, createElement(BrandMark, {}), createElement(BrandMark, {})));
  const declared = ids(html);
  assert.equal(new Set(declared).size, declared.length, "no duplicate ids");
  for (const ref of refs(html)) assert.ok(declared.includes(ref), `${ref} is declared`);
});

test("the strike is opt-out", () => {
  assert.match(renderToStaticMarkup(createElement(BrandMark, {})), /class="[^"]*mark-strike/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(BrandMark, { strike: false })), /mark-strike/);
});

test("an open sting pairs the breathing mark with a skip action", () => {
  let dismissed = 0;
  const panel = StingPanel({
    onDismiss: () => {
      dismissed += 1;
    },
  });
  const html = renderToStaticMarkup(panel);
  assert.match(html, /mark-breathe/);
  assert.match(html, /TAKEOK/);
  assert.match(html, /aria-label="Skip the brand intro"/);
  const button = findButton(panel, "Skip the brand intro");
  button.props.onClick({ stopPropagation: () => {} });
  assert.equal(dismissed, 1);
});

test("the open sting renders that panel and the closed one renders nothing", () => {
  assert.equal(renderToStaticMarkup(createElement(LogoSting, { open: false, onDismiss: () => {} })).trim(), "");
  assert.match(
    renderToStaticMarkup(createElement(LogoSting, { open: true, onDismiss: () => {} })),
    /aria-label="Skip the brand intro"/,
  );
});

function findButton(node, label) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "button" && node.props["aria-label"] === label) return node;
  for (const child of Children.toArray(node.props?.children)) {
    const found = findButton(child, label);
    if (found) return found;
  }
  return null;
}

test("a visitor who reduced motion or already saw it never gets the sting", () => {
  assert.equal(shouldPlaySting({ seen: false, reduceMotion: false }), true);
  assert.equal(shouldPlaySting({ seen: true, reduceMotion: false }), false);
  assert.equal(shouldPlaySting({ seen: false, reduceMotion: true }), false);
});
