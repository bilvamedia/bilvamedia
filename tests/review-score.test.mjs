import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { reviewScoreFromHtml } = await vite.ssrLoadModule("/lib/review-score.ts");
after(async () => vite.close());

const page = (...blocks) => `<html><head>${blocks.map((b) => `<script type="application/ld+json">${b}</script>`).join("")}</head><body></body></html>`;

test("a publisher's own Review node supplies the score", () => {
  const html = page(JSON.stringify({
    "@type": "Review",
    headline: "Eetha movie review",
    reviewRating: { "@type": "Rating", ratingValue: 3.5, bestRating: 5 },
  }));
  assert.equal(reviewScoreFromHtml(html, "Eetha"), 3.5);
});

test("a Review nested in @graph is read and a ten-point scale is halved", () => {
  const html = page(JSON.stringify({
    "@graph": [
      { "@type": "NewsArticle", headline: "Garfield TV Review" },
      { "@type": "Review", name: "Garfield TV", reviewRating: { ratingValue: 7, bestRating: 10 } },
    ],
  }));
  assert.equal(reviewScoreFromHtml(html, "Garfield TV"), 3.5);
});

test("reader-vote aggregates are refused", () => {
  const html = page(JSON.stringify({
    "@type": "NewsArticle",
    aggregateRating: { "@type": "AggregateRating", ratingValue: 4.8, ratingCount: 12000, bestRating: 5 },
  }));
  assert.equal(reviewScoreFromHtml(html, "Maatrubhumi"), 0);
});

test("a score that only appears in prose is refused", () => {
  const html = '<html><body><p>X user shared, "Rating: 4/5. The first half is good."</p></body></html>';
  assert.equal(reviewScoreFromHtml(html, "Maatrubhumi"), 0);
});

test("a letter grade in the numeric field is refused rather than mapped", () => {
  const html = page(JSON.stringify({ "@type": "Review", reviewRating: { ratingValue: "A+" } }));
  assert.equal(reviewScoreFromHtml(html, "Eetha"), 0);
});

test("an unlabelled scale above five is refused instead of guessed", () => {
  const html = page(JSON.stringify({ "@type": "Review", reviewRating: { ratingValue: 7.5 } }));
  assert.equal(reviewScoreFromHtml(html, "Eetha"), 0);
});

test("conflicting Review nodes that never name the film are refused", () => {
  const html = page(
    JSON.stringify({ "@type": "Review", name: "Other Film", reviewRating: { ratingValue: 4, bestRating: 5 } }),
    JSON.stringify({ "@type": "Review", name: "Another Film", reviewRating: { ratingValue: 2, bestRating: 5 } }),
  );
  assert.equal(reviewScoreFromHtml(html, "Eetha"), 0);
});

test("the Review that names the film wins when the page carries several", () => {
  const html = page(
    JSON.stringify({ "@type": "Review", name: "Other Film", reviewRating: { ratingValue: 1, bestRating: 5 } }),
    JSON.stringify({ "@type": "Review", itemReviewed: { name: "Eetha X" }, reviewRating: { ratingValue: 2.5, bestRating: 5 } }),
  );
  assert.equal(reviewScoreFromHtml(html, "Eetha X"), 2.5);
});

test("broken structured data cannot throw the wire build", () => {
  assert.equal(reviewScoreFromHtml('<script type="application/ld+json">{oops', "Eetha"), 0);
  assert.equal(reviewScoreFromHtml("", "Eetha"), 0);
});

test("a lone Review about a different film is refused", () => {
  const html = page(JSON.stringify({ "@type": "Review", name: "Runner", reviewRating: { ratingValue: 5, bestRating: 5 } }));
  assert.equal(reviewScoreFromHtml(html, "Eetha"), 0);
});
