/* The portal has to work at the root of its own host: on `talent.<domain>` a reader should see
   /discover, not /talent/discover. The app keeps matching logical routes, so the mapping lives in
   the router and these guard both directions of it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const root = process.cwd();
const vite = await createServer({
  root,
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true },
  appType: "custom",
});
const router = await vite.ssrLoadModule("/lib/router.tsx");
await vite.close();

const NEWS_HOST = "takeok-entertainments.netlify.app";
const PORTAL_HOST = "talent.example.com";

test("the news host keeps the /talent prefix on portal links", () => {
  assert.equal(router.hrefFor("/talent", NEWS_HOST), "/talent");
  assert.equal(router.hrefFor("/talent/discover", NEWS_HOST), "/talent/discover");
  assert.equal(router.hrefFor("/talent/profile/abc-123", NEWS_HOST), "/talent/profile/abc-123");
});

test("editorial routes are untouched on either host", () => {
  assert.equal(router.hrefFor("/news", NEWS_HOST), "/news");
  assert.equal(router.hrefFor("/youtube", NEWS_HOST), "/youtube");
  assert.equal(router.hrefFor("/news", PORTAL_HOST), "/news");
});

test("a portal host drops the doubled prefix", () => {
  assert.equal(router.hrefFor("/talent", PORTAL_HOST), "/");
  assert.equal(router.hrefFor("/talent/discover", PORTAL_HOST), "/discover");
  assert.equal(router.hrefFor("/talent/auth?reason=deletion-requested", PORTAL_HOST), "/auth?reason=deletion-requested");
});

test("only a bare talent label claims the host", () => {
  assert.equal(router.isMarketplaceHost(PORTAL_HOST), true);
  assert.equal(router.isMarketplaceHost("Talent.Example.com"), true);
  assert.equal(router.isMarketplaceHost(`www.${PORTAL_HOST}`), false);
  assert.equal(router.isMarketplaceHost(NEWS_HOST), false);
  assert.equal(router.isMarketplaceHost("localhost"), false);
});

test("a portal url resolves back to the route the app matches", () => {
  assert.equal(router.logicalPath("/", PORTAL_HOST), "/talent");
  assert.equal(router.logicalPath("/discover", PORTAL_HOST), "/talent/discover");
  assert.equal(router.logicalPath("/profile/abc-123", PORTAL_HOST), "/talent/profile/abc-123");
});

test("an old prefixed link still resolves on the portal host", () => {
  assert.equal(router.logicalPath("/talent/discover", PORTAL_HOST), "/talent/discover");
  assert.equal(router.logicalPath("/talent", PORTAL_HOST), "/talent");
});

test("the news host resolves urls unchanged", () => {
  assert.equal(router.logicalPath("/talent/discover", NEWS_HOST), "/talent/discover");
  assert.equal(router.logicalPath("/news", NEWS_HOST), "/news");
});

test("every portal route survives a url round trip on both hosts", () => {
  const routes = [
    "/talent",
    "/talent/auth",
    "/talent/discover",
    "/talent/briefs",
    "/talent/briefs/new",
    "/talent/requests",
    "/talent/privacy",
    "/talent/admin",
  ];
  for (const host of [NEWS_HOST, PORTAL_HOST]) {
    for (const route of routes) {
      assert.equal(router.logicalPath(router.hrefFor(route, host), host), route, `${host} ${route}`);
    }
  }
});

test("a link prints the href for its host", () => {
  const render = (hostname) => {
    globalThis.window = { location: { hostname, pathname: "/", search: "" } };
    try {
      const html = renderToStaticMarkup(
        createElement(router.Link, { to: "/talent/discover" }, "Browse talent"),
      );
      return /href="([^"]*)"/.exec(html)?.[1];
    } finally {
      delete globalThis.window;
    }
  };
  assert.equal(render(PORTAL_HOST), "/discover");
  assert.equal(render(NEWS_HOST), "/talent/discover");
});
