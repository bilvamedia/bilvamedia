import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {
  callApi,
  cleanupFixtures,
  db,
  expectNoHorizontalOverflow,
  fixture,
  seedPortfolioItem,
  seedProfile,
  seedVerificationCase,
  signInWithOtp,
  type Fixture,
} from "./marketplace-e2e-helpers";

// RFC 2606 reserved domain: undeliverable by design, and accepted by the hosted auth, which
// now rejects example.com outright with 400 email_address_invalid (recorded in t6-e2e18.log).
const PREFIX = `e2e-${Date.now().toString(36)}`;
const emails = {
  owner: `${PREFIX}-owner@takeok.test`,
  provider: `${PREFIX}-provider@takeok.test`,
  moderator: `${PREFIX}-mod@takeok.test`,
  outsider: `${PREFIX}-outside@takeok.test`,
  admin: `${PREFIX}-admin@takeok.test`,
  termsOwner: `${PREFIX}-terms-owner@takeok.test`,
  termsProvider: `${PREFIX}-terms-provider@takeok.test`,
  disputeOwner: `${PREFIX}-dispute-owner@takeok.test`,
  disputeProvider: `${PREFIX}-dispute-provider@takeok.test`,
  motionOwner: `${PREFIX}-motion-owner@takeok.test`,
  caseSubject: `${PREFIX}-case-subject@takeok.test`,
  codeMember: `${PREFIX}-code-member@takeok.test`,
  staleOwner: `${PREFIX}-stale-owner@takeok.test`,
  staleProvider: `${PREFIX}-stale-provider@takeok.test`,
  staleProvider2: `${PREFIX}-stale-provider-2@takeok.test`,
  alertMember: `${PREFIX}-alert-member@takeok.test`,
  filterMember: `${PREFIX}-filter-member@takeok.test`,
  refreshMod: `${PREFIX}-refresh-mod@takeok.test`,
  refreshSubject: `${PREFIX}-refresh-subject@takeok.test`,
  workMember: `${PREFIX}-work-member@takeok.test`,
  sheetViewer: `${PREFIX}-sheet-viewer@takeok.test`,
  sheetSubject: `${PREFIX}-sheet-subject@takeok.test`,
};

type Mode = "paid" | "barter";

// Each negative is proven by both halves of the contract: the transport status and the machine code
// in the body. "Any 4xx" would let a 422 validation slip pass as a 403 authorization refusal.
async function expectRejection(response: Response, status: number, code: string) {
  const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
  expect(`${response.status} ${body?.error?.code ?? "no code"}`, JSON.stringify(body)).toBe(`${status} ${code}`);
}

// Matching an action by its parsed query key, rather than a glob over the whole URL, keeps the
// intercept on exactly one endpoint: a "*brief.get*" substring also matches brief.create's body text.
function actionMatches(action: string) {
  return (url: URL) => url.pathname.endsWith("/marketplace") && url.searchParams.get("action") === action;
}

// A transport refusal is what the live regions have to react to, so these cases supply the status and
// code the server would use instead of waiting for a state the hosted project cannot be put in on demand.
function refusal(status: number, code: string, message: string) {
  return { status, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code, message } }) };
}

// Steps 4 and 5 ask for the paid-workflow states to be checked, and an impact filter would hide the
// moderate findings, so the whole violation list has to be empty.
async function expectNoAxeViolations(page: Page) {
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((v) => `${v.impact ?? "none"} ${v.id} ${v.nodes.map((n) => n.target.join(" "))}`)).toEqual([]);
}

test.describe.configure({ mode: "serial" });

// A failure mid-file skips the remaining tests along with their cleanup, so the purge also runs at
// file scope to keep the hosted project free of this run's fixtures.
test.afterAll(async () => {
  await cleanupFixtures(Object.values(emails));
});

let briefId = "";
let requestId = "";
let providerProfileId = "";

// Each published brief needs its own title: a completed collaboration leaves the brief published, so
// two tests that both open a "paid brief" would match the same card and the click would be ambiguous.
let briefSeq = 0;
const briefTitles = new Map<string, string>();

// The composer is the same form on /talent/briefs/new and inside the briefs list, so every
// locator here stays on labels the rendered form actually uses.
// `signIn: false` publishes into the session the caller already holds. The hosted auth service caps an
// identity at two OTP sends per hour, so a second send for the same member would fail the case on a rate
// limit instead of on the behavior under test — and publishing twice in one session is what a member does.
async function publishBrief(page, owner: Fixture, mode: Mode, { signIn = true }: { signIn?: boolean } = {}) {
  const title = `${PREFIX}-${++briefSeq} ${mode} brief`;
  if (signIn) await signInWithOtp(page, owner.email);
  await page.goto("/talent/briefs/new");
  await expect(page.getByRole("heading", { name: "Write a brief" })).toBeVisible({ timeout: 20000 });
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Description").fill(`A ${mode} engagement produced end to end in the e2e pilot.`);
  await page.getByLabel("Deliverables").fill("One finished scene, delivered as an mp4.");
  await page.getByLabel("Acceptance criteria").fill("Scene matches the brief and passes the provider's own check.");
  await page.getByLabel("Roles needed (select at least one, up to 8)").selectOption({ label: "Actor" });
  await page.getByLabel("Skills needed (select at least one, up to 30)").selectOption({ label: "Screen acting" });
  await page.getByLabel("Deadline").fill(new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10));
  await page.getByLabel("City").fill("Mumbai");
  await page.getByLabel("Languages (comma separated)").fill("English");
  await page.getByLabel("Collaboration mode").selectOption(mode);
  if (mode === "paid") {
    await page.getByLabel("Minimum budget (INR, optional)").fill("10000");
    await page.getByLabel("Maximum budget (INR, optional)").fill("20000");
    await page.getByLabel("External payment channel").fill("Bank transfer outside Takeok");
  } else {
    await page.getByLabel("Reciprocal deliverable").fill("An edited trailer in return.");
  }
  await page.getByLabel("Usage rights").fill("Pilot usage for one year.");
  await page.getByLabel("Attribution").fill("Credit the provider in the end card.");
  await page.getByLabel("Cancellation terms").fill("Either side may cancel before work starts.");
  await page.getByRole("button", { name: "Publish brief" }).click();
  await expect(page.getByText("Brief published.", { exact: false })).toBeVisible({ timeout: 20000 });
  await page.goto("/talent/briefs");
  // The card's only anchor is labelled "Open brief", so the title has to be matched on the heading
  // inside the article rather than on the link name.
  await page.getByRole("article")
    .filter({ has: page.getByRole("heading", { name: title }) })
    .getByRole("link", { name: "Open brief" })
    .click();
  await expect(page).toHaveURL(/\/talent\/briefs\/[0-9a-f-]{36}$/i);
  const publishedId = new URL(page.url()).pathname.split("/").pop()!;
  briefTitles.set(publishedId, title);
  return publishedId;
}

// The recipient writes the first signed terms version; the owner then signs what is on screen.
async function fillPaidTerms(page) {
  await page.getByLabel("Production deliverables (one per line)").fill("One finished scene, delivered as an mp4.");
  await page.getByLabel("Deadlines as ISO date-times (one per line)").fill(new Date(Date.now() + 7 * 86400000).toISOString());
  await page.getByLabel("Revision limit").fill("1");
  await page.getByLabel("Usage rights").fill("Pilot usage for one year.");
  await page.getByLabel("Attribution").fill("Credit the provider in the end card.");
  await page.getByLabel("Cancellation terms").fill("Either side may cancel before work starts.");
  await page.getByLabel("Amount in INR").fill("15000");
  await page.getByLabel("Milestones (one per line)").fill("Half on acceptance, half on delivery.");
  await page.getByLabel("External payment channel").fill("Bank transfer outside Takeok");
}

// The provider list is shared across fixtures in one run, so every picker is pinned to this run's slug.
async function selectProviderAndSend(page, providerSlug: string) {
  await page.getByRole("radio", { name: new RegExp(`Profile for ${providerSlug}`) }).check();
  await page.getByRole("button", { name: "Send request" }).click();
  await expect(page.getByText("Request sent to", { exact: false })).toBeVisible({ timeout: 20000 });
  await page.goto("/talent/requests");
  await page.getByRole("tab", { name: "Sent" }).click();
  await page.getByRole("button", { name: new RegExp(`Profile for ${providerSlug}`) }).first().click();
  await expect(page).toHaveURL(/\/talent\/requests\/[0-9a-f-]{36}$/i);
  return new URL(page.url()).pathname.split("/").pop()!;
}

// The recipient writes the first terms version; the brief owner then signs exactly what is on screen.
async function signBothParties(page, requestId: string, providerEmail: string, ownerEmail: string) {
  await signInWithOtp(page, providerEmail);
  await page.goto(`/talent/requests/${requestId}`);
  await page.getByRole("button", { name: "Accept request", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Agree on terms" })).toBeVisible({ timeout: 20000 });
  await fillPaidTerms(page);
  await page.getByRole("button", { name: "Sign agreement" }).click();
  await expect(page.getByText("You signed agreement version", { exact: false })).toBeVisible({ timeout: 20000 });
  await signInWithOtp(page, ownerEmail);
  await page.goto(`/talent/requests/${requestId}`);
  await expect(page.getByText("These terms are read-only")).toBeVisible({ timeout: 20000 });
  await page.getByRole("button", { name: "Sign current terms" }).click();
  await expect(page.getByText("Both signatures are in")).toBeVisible({ timeout: 20000 });
}

test("route separation, discovery, and brief discovery", async ({ page }) => {
  await page.goto("/talent");
  await expect(page.getByText("Registration is open")).toBeVisible();
  await expect(page.locator('nav[aria-label="Marketplace"]')).toHaveCount(1);
  await expect(page.locator('nav[aria-label="Sections"]')).toHaveCount(0);
  await page.goto("/news");
  await expect(page.locator('[aria-label="Latest headlines"]')).toHaveCount(1);
  await expect(page.locator('nav[aria-label="Marketplace"]')).toHaveCount(0);
});

// The 390px header ran its pills as one nowrap strip inside an overflow-x-auto nav: measured scrollWidth
// 374 against clientWidth 358, so 16px of the last pill ("My profile") was hidden in the strip. The page
// itself never overflows horizontally, so expectNoHorizontalOverflow and axe cannot see the clip; this
// case measures the nav's own box on the cheapest surface that renders the shell — the guest landing page.
test("@navclip the marketplace nav never hides a pill at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/talent");
  const nav = page.locator('nav[aria-label="Marketplace"]');
  await expect(nav.getByRole("link", { name: "My profile" })).toBeVisible({ timeout: 20000 });
  const geometry = await nav.evaluate((el) => {
    const links = Array.from(el.querySelectorAll("a"));
    const last = links[links.length - 1];
    const lastRect = last.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const client = {
      left: box.left + parseFloat(style.borderLeftWidth),
      top: box.top + parseFloat(style.borderTopWidth),
      right: box.left + parseFloat(style.borderLeftWidth) + el.clientWidth,
      bottom: box.top + parseFloat(style.borderTopWidth) + el.clientHeight,
    };
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      lastText: (last.textContent ?? "").trim(),
      inside:
        lastRect.left >= client.left - 0.5 &&
        lastRect.right <= client.right + 0.5 &&
        lastRect.top >= client.top - 0.5 &&
        lastRect.bottom <= client.bottom + 0.5,
    };
  });
  expect(geometry.lastText, `the last nav pill is the one that clips: ${JSON.stringify(geometry)}`).toBe("My profile");
  expect(geometry.scrollWidth, `the nav clips ${geometry.scrollWidth - geometry.clientWidth}px of its pills: ${JSON.stringify(geometry)}`).toBeLessThanOrEqual(geometry.clientWidth);
  expect(geometry.inside, `the last pill is not fully inside the nav's client box: ${JSON.stringify(geometry)}`).toBe(true);
  await expectNoHorizontalOverflow(page);
});

// WCAG 2.5.8 Target Size (Minimum) is an AA floor of 24x24 CSS px; 44x44 is the AAA bar, not this test.
// A control wrapped by a <label> is clickable through the whole label, so the measured target is the
// union of the two boxes -- that is the understanding-document reading, not a loosening of the floor.
const TARGET_FLOOR = 24;


async function collectSmallTargets(page: Page) {
  return page.evaluate((floor: number) => {
    const selector = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="tab"]';
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    };
    const nameOf = (el: Element) => ((el as HTMLElement).innerText || el.getAttribute("aria-label") || el.getAttribute("name") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 40);
    const offenders: { tag: string; name: string; w: number; h: number; via: string }[] = [];
    for (const el of Array.from(document.querySelectorAll(selector))) {
      const node = el as HTMLElement;
      if (node.tagName === "INPUT" && (node as HTMLInputElement).type === "hidden") continue;
      const cs = getComputedStyle(node);
      if (cs.display === "none" || cs.visibility === "hidden" || node.getAttribute("aria-hidden") === "true") continue;
      const own = box(node);
      if (own.w === 0 && own.h === 0) continue;
      const label = node.closest("label");
      const via = label ? "label" : "self";
      const measured = label
        ? { w: Math.max(own.w, box(label).w), h: Math.max(own.h, box(label).h) }
        : own;
      if (measured.w >= floor && measured.h >= floor) continue;
      // The 2.5.8 inline exception: a target sitting inside a sentence of text is exempt.
      const parent = node.parentElement;
      const surroundedByText =
        !!parent &&
        Array.from(parent.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
      if (surroundedByText && cs.display.includes("inline")) continue;
      offenders.push({ tag: node.tagName.toLowerCase(), name: nameOf(node), w: measured.w, h: measured.h, via });
    }
    return offenders;
  }, TARGET_FLOOR);

}

test("@targetsize every visible control meets the 24x24 target floor at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/talent");
  await expect(page.locator('nav[aria-label="Marketplace"]').getByRole("link", { name: "My profile" })).toBeVisible({
    timeout: 20000,
  });
  const discover = await collectSmallTargets(page);
  await page.goto("/talent/auth");
  await expect(page.getByRole("heading", { name: "Sign in to the exchange" })).toBeVisible({ timeout: 20000 });
  const auth = await collectSmallTargets(page);
  const offenders = [...discover, ...auth];
  expect(
    offenders,
    `${offenders.length} target(s) under 24x24 at 390px (discover=${discover.length}, auth=${auth.length}): ${JSON.stringify(
      offenders.slice(0, 8),
    )}`
  ).toHaveLength(0);
  await expectNoHorizontalOverflow(page);
});

test("a non-owner never sees a request form or provider list", async ({ page }) => {
  const provider = await fixture(emails.provider);
  providerProfileId = await seedProfile(provider.userId, `${PREFIX}-provider`, { published: true });
  await seedPortfolioItem(providerProfileId);
  const owner = await fixture(emails.owner);
  const ownerProfileId = await seedProfile(owner.userId, `${PREFIX}-owner`, { published: true });
  await seedPortfolioItem(ownerProfileId);
  await signInWithOtp(page, provider.email);
  await page.goto("/talent/briefs");
  await expect(page.getByRole("heading", { name: "Opportunities" })).toBeVisible({ timeout: 20000 });
  await expect(page.getByText("Eligible providers")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send request" })).toHaveCount(0);
});

test("the paid workflow runs from publish to completion and reviews", async ({ page }) => {
  // Cancellation, dispute, and completion confirmations run through window.confirm, which
  // Playwright dismisses by default; the golden path needs the accept side of each.
  page.on("dialog", (dialog) => void dialog.accept());
  const owner = await fixture(emails.owner);
  const provider = await fixture(emails.provider);
  const moderator = await fixture(emails.moderator, { role: "moderator" });

  briefId = await publishBrief(page, owner, "paid");
  expect(briefId).toMatch(/[0-9a-f-]{36}/i);

  await page.goto("/talent/briefs");
  await expect(page.getByRole("heading", { name: "Opportunities" })).toBeVisible({ timeout: 20000 });
  await expectNoHorizontalOverflow(page);
  await expectNoAxeViolations(page);

  // The owner selects the provider from eligible providers and sends the request.
  await page.goto(`/talent/briefs/${briefId}`);
  await expect(page.getByText("Takeok does not hold funds or provide payment protection")).toBeVisible();
  await expectNoAxeViolations(page);
  requestId = await selectProviderAndSend(page, `${PREFIX}-provider`);

  // The provider reads the same brief without any owner-side request tooling.
  await signInWithOtp(page, emails.provider);
  await page.goto(`/talent/briefs/${briefId}`);
  await expect(page.getByText("Brief owners send requests.")).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole("button", { name: "Send request" })).toHaveCount(0);

  await signBothParties(page, requestId, emails.provider, emails.owner);
  // Once both signatures are in, no signature control is offered again.
  await expect(page.getByRole("button", { name: "Sign agreement" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign current terms" })).toHaveCount(0);
  await expectNoAxeViolations(page);

  // The provider uploads a synthetic deliverable, replaces it once, then confirms the final work.
  await signInWithOtp(page, emails.provider);
  await page.goto(`/talent/requests/${requestId}`);
  await expect(page.getByRole("heading", { name: "Submit work" })).toBeVisible({ timeout: 20000 });
  await expectNoAxeViolations(page);
  const synthetic = Buffer.from("%PDF-1.4 e2e synthetic deliverable");
  await page.getByLabel("Submission notes").fill("Finished scene delivered as an mp4, matching the brief.");
  await page.locator('input[type="file"]').setInputFiles({ name: "deliverable.pdf", mimeType: "application/pdf", buffer: synthetic });
  await expect(page.getByText("deliverable.pdf is ready to submit.")).toBeVisible({ timeout: 60000 });
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(page.getByText("Submission recorded")).toBeVisible({ timeout: 30000 });
  await page.getByLabel("Submission notes").fill("Second cut with the corrected end card.");
  await page.locator('input[type="file"]').setInputFiles({ name: "deliverable-v2.pdf", mimeType: "application/pdf", buffer: synthetic });
  await expect(page.getByText("deliverable-v2.pdf is ready to submit.")).toBeVisible({ timeout: 60000 });
  await page.getByRole("button", { name: "Replace submission" }).click();
  await expect(page.getByText("Submission recorded")).toBeVisible({ timeout: 30000 });
  await expect(page.getByText("Version 2 · current")).toBeVisible({ timeout: 20000 });
  await expect(page.getByText("Version 1 · replaced")).toBeVisible();
  // The agreed revision limit of one is spent, so the replace control disappears.
  await expect(page.getByRole("heading", { name: "Replace submission" })).toHaveCount(0);
  await page.getByRole("button", { name: "Confirm final submission" }).click();
  await expect(page.getByText("You confirmed the final work")).toBeVisible({ timeout: 20000 });

  // The owner reports the provider profile and blocks them while the request still accepts messages,
  // so the refusal can only come from the block.
  await signInWithOtp(page, emails.owner);
  await page.goto(`/talent/profile/${providerProfileId}`);
  // Other suites leave open cases in the same reports queue, so this run's case is identified by
  // diffing the queue's ids around the submit rather than clicking whichever row sorts first.
  const queueIds = async () => {
    const listed = await callApi("admin.queue.list&queue=reports", moderator.token);
    expect(listed.status, JSON.stringify(await listed.clone().json())).toBe(200);
    const body = (await listed.json()) as { items: Array<{ id: string }> };
    return new Set(body.items.map((item) => item.id));
  };
  const casesBefore = await queueIds();
  await page.getByRole("button", { name: "Report or block" }).click();
  await expect(page.getByRole("button", { name: "Submit report" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Submit report" })).toBeHidden();
  await page.getByRole("button", { name: "Report or block" }).click();
  await page.getByLabel("Reason").selectOption({ index: 1 });
  await page.getByLabel("Details").fill("E2E report for the moderation queue.");
  await page.getByRole("button", { name: "Submit report" }).click();
  // The dialog used to close as its only success signal, so a report the server never accepted looked
  // identical to one it did. The confirmation has to name the report itself.
  await expect(page.getByRole("status").filter({ hasText: /Report filed/ })).toBeVisible({ timeout: 20000 });
  const created = await callApi("admin.queue.list&queue=reports", moderator.token);
  const casesAfter = new Set(((await created.json()) as { items: Array<{ id: string }> }).items.map((item) => item.id));
  const filed = [...casesAfter].filter((id) => !casesBefore.has(id));
  expect(filed, "the submitted report must appear as exactly one new case in the queue").toHaveLength(1);
  await page.getByRole("button", { name: "Block user" }).click();
  await page.getByRole("button", { name: "Confirm block" }).click();
  await expect(page.getByText("You blocked this member", { exact: false })).toBeVisible({ timeout: 20000 });

  // The collaboration composer closes too: the request is still open for messages, yet the block wins.
  await page.goto(`/talent/requests/${requestId}`);
  await expect(page.getByText("Messaging is paused because one of you blocked the other")).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0);
  const blockedMessage = await callApi("message.send", provider.token, {
    requestId, body: "Message after the block.", clientMessageId: crypto.randomUUID(),
  });
  await expectRejection(blockedMessage, 403, "blocked");

  // A block stops messages and new requests, not the settlement of work already agreed.
  await expect(page.getByRole("button", { name: "Confirm completion" })).toBeVisible({ timeout: 20000 });
  await page.getByRole("button", { name: "Confirm completion" }).click();
  await expect(page.getByText("Collaboration completed")).toBeVisible({ timeout: 20000 });

  // Both parties leave one immutable review; the author may only ask a moderator for a correction.
  await expect(page.getByRole("heading", { name: "Leave a review" })).toBeVisible({ timeout: 20000 });
  await page.getByLabel("Rating").selectOption("5");
  await page.getByLabel("Comment").fill("Clear brief, delivered on time.");
  await page.getByRole("button", { name: "Publish review" }).click();
  await expect(page.getByText("Review published", { exact: false })).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole("heading", { name: "Request a moderated correction" })).toBeVisible({ timeout: 20000 });
  await signInWithOtp(page, emails.provider);
  await page.goto(`/talent/requests/${requestId}`);
  await page.getByLabel("Rating").selectOption("5");
  await page.getByLabel("Comment").fill("Paid promptly through the agreed channel.");
  await page.getByRole("button", { name: "Publish review" }).click();
  await expect(page.getByText("Review published", { exact: false })).toBeVisible({ timeout: 20000 });

  // The moderator resolves the case this run filed, pinned to the id the queue diff returned.
  await signInWithOtp(page, emails.moderator);
  await page.goto("/talent/admin");
  await page.getByRole("button", { name: "reports", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`Profile case ${filed[0].slice(0, 8)} — open`) }).click();
  await page.getByLabel("Reason or resolution").fill("E2E moderation closed the report.");
  await page.getByRole("button", { name: "Apply decision" }).click();
  await expect(page.getByText("Report closed", { exact: false })).toBeVisible({ timeout: 20000 });
});

test("an amendment resets both signatures and cancellation needs the other side", async ({ page }) => {
  page.on("dialog", (dialog) => void dialog.accept());
  const owner = await fixture(emails.termsOwner);
  const provider = await fixture(emails.termsProvider);
  await seedProfile(owner.userId, `${PREFIX}-terms-owner`, { published: true });
  const providerSlug = `${PREFIX}-terms-provider`;
  await seedProfile(provider.userId, providerSlug, { published: true });

  const brief = await publishBrief(page, owner, "paid");
  await page.goto(`/talent/briefs/${brief}`);
  const request = await selectProviderAndSend(page, providerSlug);
  await signBothParties(page, request, emails.termsProvider, emails.termsOwner);
  await expect(page.getByRole("heading", { name: "Agreement version 1" })).toBeVisible({ timeout: 20000 });

  // Amending supersedes the signed terms and nobody has accepted version 2 yet.
  await page.getByRole("button", { name: "Propose amendment" }).click();
  await expect(page.getByRole("heading", { name: "Propose amended terms" })).toBeVisible();
  await fillPaidTerms(page);
  await page.getByLabel("Amount in INR").fill("18000");
  await page.getByRole("button", { name: "Propose amendment" }).click();
  await expect(page.getByRole("heading", { name: "Agreement version 2" })).toBeVisible({ timeout: 20000 });
  await expect(page.getByText("Awaiting both signatures.")).toBeVisible();
  await page.getByRole("button", { name: "Sign current terms" }).click();
  await expect(page.getByText("You signed agreement version 2")).toBeVisible({ timeout: 20000 });
  // signBothParties leaves the owner signed in, and the owner just proposed and signed version 2, so
  // the second signature on that version has to come from the provider.
  await signInWithOtp(page, emails.termsProvider);
  await page.goto(`/talent/requests/${request}`);
  await page.getByRole("button", { name: "Sign current terms" }).click();
  await expect(page.getByText("Both signatures are in")).toBeVisible({ timeout: 20000 });
  // The amendment changed the request, so a stale expected version is refused. The version check runs
  // ahead of every transition branch (0007_collaboration.sql:203), so the machine code is pinned: an
  // assertion on the status alone would let a same-status refusal for another cause pass.
  const stale = await callApi("request.transition", provider.token, { requestId: request, action: "open_dispute", expectedVersion: 1 });
  await expectRejection(stale, 409, "version_conflict");

  // Active cancellation is two-sided, and the initiator cannot confirm their own request.
  await signInWithOtp(page, emails.termsOwner);
  await page.goto(`/talent/requests/${request}`);
  await page.getByRole("button", { name: "Request cancellation" }).click();
  await expect(page.getByText("Cancellation requested. Your collaborator must confirm it.")).toBeVisible({ timeout: 20000 });
  // The state banner and the history list both record the request, so the assertion names the banner
  // sentence rather than the shared "Cancellation requested by" prefix.
  await expect(page.getByText("Cancellation requested by You. The collaboration stays active")).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm cancellation" })).toHaveCount(0);
  await signInWithOtp(page, emails.termsProvider);
  await page.goto(`/talent/requests/${request}`);
  await page.getByRole("button", { name: "Confirm cancellation" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Cancelled" })).toBeVisible({ timeout: 20000 });

  // Before any signature, one participant is enough to close the collaboration.
  const secondBrief = await publishBrief(page, owner, "paid");
  await page.goto(`/talent/briefs/${secondBrief}`);
  const secondRequest = await selectProviderAndSend(page, providerSlug);
  await signInWithOtp(page, emails.termsProvider);
  await page.goto(`/talent/requests/${secondRequest}`);
  await page.getByRole("button", { name: "Accept request", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Agree on terms" })).toBeVisible({ timeout: 20000 });
  await page.getByRole("button", { name: "Cancel collaboration" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Cancelled" })).toBeVisible({ timeout: 20000 });
});

test("a disputed collaboration gives a moderator time-limited message access", async ({ page }) => {
  page.on("dialog", (dialog) => void dialog.accept());
  const owner = await fixture(emails.disputeOwner);
  const provider = await fixture(emails.disputeProvider);
  const moderator = await fixture(emails.moderator, { role: "moderator" });
  const admin = await fixture(emails.admin, { role: "admin" });
  await seedProfile(owner.userId, `${PREFIX}-dispute-owner`, { published: true });
  const providerSlug = `${PREFIX}-dispute-provider`;
  await seedProfile(provider.userId, providerSlug, { published: true });

  const brief = await publishBrief(page, owner, "paid");
  await page.goto(`/talent/briefs/${brief}`);
  const request = await selectProviderAndSend(page, providerSlug);
  await signBothParties(page, request, emails.disputeProvider, emails.disputeOwner);

  // Messaging is open while the collaboration is active, then the provider disputes the work.
  await signInWithOtp(page, emails.disputeProvider);
  await page.goto(`/talent/requests/${request}`);
  await page.getByLabel("Message").fill("Delivering the final cut now.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Delivering the final cut now.")).toBeVisible({ timeout: 20000 });
  await page.getByRole("button", { name: "Open dispute" }).click();
  await expect(page.getByText("Dispute opened. A moderator will review the collaboration.")).toBeVisible({ timeout: 20000 });

  // A moderator reads nothing until an admin binds a grant to an open case. The request is disputed,
  // so the refusal names the grant rather than participation (messages.ts:22-23).
  await expectRejection(await callApi(`message.list&request_id=${request}`, moderator.token), 403, "message_access_required");
  const report = await callApi("report.create", owner.token, {
    subjectType: "request", subjectId: request, reason: "payment_scam", details: "E2E dispute needing moderator message access.",
  });
  expect(report.status).toBe(201);
  // Other tests leave open cases in the same queue, so the panel has to be opened on this case id
  // rather than on whichever row happens to sort first.
  const caseId = ((await report.json()) as { report: { id: string } }).report.id;

  await signInWithOtp(page, emails.admin);
  await page.goto("/talent/admin");
  await page.getByRole("button", { name: "reports", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`case ${caseId.slice(0, 8)} — open`) }).click();
  await expect(page.getByText("Time-limited moderator access")).toBeVisible({ timeout: 20000 });
  await page.getByLabel("Moderator user ID").fill(moderator.userId);
  await page.getByLabel("Access reason").fill("E2E review of the disputed conversation.");
  await page.getByRole("button", { name: "Grant 30-minute access" }).click();
  await expect(page.getByText("Active grant expires")).toBeVisible({ timeout: 20000 });
  // The grant has to reveal the conversation itself, not just answer 200 with an empty list.
  const grantedRead = await callApi(`message.list&request_id=${request}`, moderator.token);
  expect(grantedRead.status).toBe(200);
  const grantedBody = await grantedRead.json() as { messages: { body: string }[] };
  expect(grantedBody.messages.map((message) => message.body)).toContain("Delivering the final cut now.");

  await page.getByLabel("Revocation reason").fill("E2E review finished early.");
  await page.getByRole("button", { name: "Revoke access" }).click();
  await expect(page.getByText("Access revoked.")).toBeVisible({ timeout: 20000 });
  await expectRejection(await callApi(`message.list&request_id=${request}`, moderator.token), 403, "message_access_required");

  // The admin settles the dispute and the collaboration resumes at its previous state.
  await page.getByRole("button", { name: "disputes", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`^Collaboration ${request.slice(0, 8)}`) }).click();
  await page.getByLabel("Reason or resolution").fill("E2E dispute resumed the collaboration.");
  await page.getByRole("button", { name: "Apply decision" }).click();
  await expect(page.getByText("Dispute resolved.")).toBeVisible({ timeout: 20000 });
  await signInWithOtp(page, emails.disputeProvider);
  await page.goto(`/talent/requests/${request}`);
  await expect(page.getByRole("button", { name: "Propose amendment" })).toBeVisible({ timeout: 20000 });
});

test("the barter workflow completes with no paid fields and no credit language", async ({ page }) => {
  const owner = await fixture(emails.owner);
  const brief = await publishBrief(page, owner, "barter");
  await page.goto(`/talent/briefs/${brief}`);
  await expect(page.getByText("This is a direct exchange of work, not transferable Takeok credit")).toBeVisible();
  await expect(page.getByText("Takeok does not hold funds")).toHaveCount(0);
  // The detail page states the exchange in its own words rather than repeating the form label, so the
  // assertion checks the value the owner entered.
  await expect(page.getByText("In exchange for: An edited trailer in return.")).toBeVisible();
});

test("authorization negatives hold over the API", async () => {
  const provider = await fixture(emails.provider);
  const outsider = await fixture(emails.outsider);
  const owner = await fixture(emails.owner);

  // 0007:260 rejects a self-request before any lookup, so the code is the submission one.
  const selfRequest = await callApi("request.create", provider.token, { briefId, recipientUserId: provider.userId });
  await expectRejection(selfRequest, 422, "invalid_submission");

  // The recipient check sits behind brief ownership (0007:276), so a non-owner cannot even learn
  // whether the brief exists: the refusal is the same 404 as for a withdrawn brief.
  const foreignBrief = await callApi("request.create", provider.token, { briefId, recipientUserId: outsider.userId });
  await expectRejection(foreignBrief, 404, "brief_not_found");

  // The owner may send, but only to a provider the brief actually fits: the outsider has no
  // profile, so marketplace_provider_ineligibility answers profile_unavailable (0007:302).
  const ineligibleRecipient = await callApi("request.create", owner.token, { briefId, recipientUserId: outsider.userId });
  await expectRejection(ineligibleRecipient, 409, "profile_unavailable");

  const outsiderMessages = await callApi(`message.list&request_id=${requestId}`, outsider.token);
  await expectRejection(outsiderMessages, 403, "forbidden");

  for (const action of ["accept", "cancel", "open_dispute"]) {
    const response = await callApi("request.transition", outsider.token, { requestId, action, expectedVersion: 1 });
    // Participation is checked before the version (0007:198 then :204), so a stale expectedVersion
    // cannot be used to tell an outsider's refusal apart from a concurrent edit.
    await expectRejection(response, 403, "forbidden");
  }

  // activate / submit / confirm_completion belong to the dedicated agreement, submission and
  // completion actions. The deployed schema refuses them at the boundary (requests.test.mjs:233
  // proves the same rule against the RPC), so the browser suite holds it against the live function.
  for (const action of ["activate", "submit", "confirm_completion"]) {
    const response = await callApi("request.transition", owner.token, { requestId, action, expectedVersion: 1 });
    await expectRejection(response, 422, "validation_failed");
  }

  // An unknown private path is answered with the same 404 as an unowned one, so the route cannot be
  // used to enumerate which evidence files exist (media.ts:146-180).
  const outsiderEvidence = await callApi("media.signDownload", outsider.token, { bucket: "verification-private", path: `${PREFIX}/none.pdf` });
  await expectRejection(outsiderEvidence, 404, "media_not_found");

  const outsiderReview = await callApi("review.create", outsider.token, { requestId, rating: 5, comment: "Not a participant." });
  await expectRejection(outsiderReview, 404, "request_not_found");

  // The fixtures for every workflow above stay live until the API negatives have run against
  // the real brief and request, so all of them are cleaned up here.
  await cleanupFixtures(Object.values(emails));
});

test("admin queue states pass axe and keyboard checks", async ({ page }) => {
  await fixture(emails.moderator, { role: "moderator" });
  // The audit needs a populated queue. On an empty list the only tabbable controls are the shell's nav
  // links, and the earlier cases leave rows behind, so a solo run and a full run would audit different
  // DOM. The case is seeded before the page loads so both runs see the same controls.
  const subject = await fixture(emails.caseSubject, { approved: false });
  await seedVerificationCase(subject.userId);
  await signInWithOtp(page, emails.moderator);
  await page.goto("/talent/admin");
  await expect(page.getByRole("heading", { name: /moderation|admin/i })).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole("button", { name: /^Verification case / }).first()).toBeVisible({ timeout: 20000 });
  await expectNoAxeViolations(page);
  await expectNoHorizontalOverflow(page);

  // Keyboard control: every Tab stop shows a visible focus ring and traversal is not trapped.
  const stops: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press("Tab");
    stops.push(await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return "none";
      const label = (el.getAttribute("aria-label") ?? el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24);
      return `${el.tagName}|${label}|${getComputedStyle(el).outlineWidth}`;
    }));
  }
  // Six presses must reach six different controls, each with the 2px ring: a trap would repeat a stop
  // and a suppressed ring would repeat the identity string.
  expect(new Set(stops).size).toBe(6);
  for (const stop of stops) {
    expect(stop, `focus stop ${stop}`).not.toMatch(/^BODY/);
    expect(stop, `focus stop ${stop}`).toMatch(/\|2px$/);
  }
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.activeElement?.tagName ?? "")).not.toBe("BODY");

  // The queue page is only a list until a case is opened, and the decision controls live in that
  // panel, so the panel needs its own pass.
  await page.getByRole("button", { name: /^Verification case / }).first().click();
  await expect(page.getByRole("heading", { name: /^Review / })).toBeVisible({ timeout: 20000 });
  await expectNoAxeViolations(page);
  await expectNoHorizontalOverflow(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await expectNoHorizontalOverflow(page);
  await cleanupFixtures([emails.moderator, emails.caseSubject]);
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("marketplace cards and controls compute to no movement", async ({ page }) => {
    const owner = await fixture(emails.motionOwner);
    await publishBrief(page, owner, "paid");
    await page.goto("/talent/briefs");
    await expect(page.getByRole("link", { name: "Open brief" }).first()).toBeVisible({ timeout: 20000 });
    const motion = await page.evaluate(() => {
      const sample = (selector: string) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const style = getComputedStyle(el);
        return { transition: style.transitionDuration, animation: style.animationName };
      };
      return { link: sample("a"), button: sample("button"), card: sample(".plate-hover") };
    });
    expect(motion.link).not.toBeNull();
    expect(motion.button).not.toBeNull();
    expect(motion.card).not.toBeNull();
    for (const entry of [motion.link, motion.button, motion.card]) {
      const durations = (entry?.transition ?? "").split(",").map((value) => value.trim());
      expect(durations.length).toBeGreaterThan(0);
      expect(durations.every((value) => value === "0s")).toBe(true);
    }
    expect(motion.card?.animation).toBe("none");
    await page.setViewportSize({ width: 1440, height: 900 });
    await expectNoHorizontalOverflow(page);
    await cleanupFixtures([emails.motionOwner]);
  });
});

// The sign-in wrapper used to return supabase-js's { error } object untouched instead of raising it,
// so the page's success branch ran and promised a code the provider never delivered.
test("a refused email code is announced, not glossed over", async ({ page }) => {
  const member = await fixture(emails.codeMember);
  const otpEndpoint = (url: URL) => url.pathname.endsWith("/auth/v1/otp");
  try {
    await page.route(otpEndpoint, (route) => route.fulfill({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({ error_code: "over_email_sent_limit", msg: "You have reached the maximum number of email attempts for this identity." }),
    }));
    await page.goto("/talent/auth");
    await page.getByLabel("Email").fill(member.email);
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Email me a code" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /maximum number of email attempts/ })).toBeVisible({ timeout: 20000 });
    await expect(page.getByRole("status").filter({ hasText: /Check your email/ })).toHaveCount(0);
    await expect(page.getByLabel("One-time code")).toHaveCount(0);
    await page.unroute(otpEndpoint);
    // The recovery half asserts that the form becomes usable again after a refusal. Whether the hosted
    // mailer accepted the retry is not part of that claim, and its 2-sends-per-hour built-in quota is
    // what made the case unrunnable, so the second send is answered locally (same reasoning as the
    // sign-in helper); the 400 on /auth/v1/verify below is still what the page has to survive.
    await page.route(otpEndpoint, (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ user: null, session: null, message_id: "e2e-transport-stub" }),
    }));
    await page.getByRole("button", { name: "Email me a code" }).click();
    await expect(page.getByLabel("One-time code")).toBeVisible({ timeout: 20000 });
    await page.route((url: URL) => url.pathname.endsWith("/auth/v1/verify"), (route) => route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error_code: "validation_failed", msg: "Token has expired or is invalid" }),
    }));
    await page.getByLabel("One-time code").fill("000000");
    await page.getByRole("button", { name: "Verify code" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /Token has expired or is invalid/ })).toBeVisible({ timeout: 20000 });
    await expect(page.getByRole("status").filter({ hasText: /Signed in/ })).toHaveCount(0);
    await expect(page).toHaveURL(/\/talent\/auth/);
    // The form stays usable: a rejected code must not leave the member with a dead submit control.
    await expect(page.getByRole("button", { name: "Verify code" })).toBeEnabled();
  } finally {
    await cleanupFixtures([emails.codeMember]);
  }
});

// Opening a second collaboration replaces six pieces of detail state at once. Without the generation
// stamp, the first request's late brief.get repaints the panel the member already left.
test("a slow collaboration load cannot repaint the panel you left", async ({ page }) => {
  const owner = await fixture(emails.staleOwner);
  const firstProvider = await fixture(emails.staleProvider);
  const secondProvider = await fixture(emails.staleProvider2);
  const firstSlug = `${PREFIX}-stale-a`;
  const secondSlug = `${PREFIX}-stale-b`;
  await seedProfile(owner.userId, `${PREFIX}-stale-owner`, { published: true });
  await seedProfile(firstProvider.userId, firstSlug, { published: true });
  await seedProfile(secondProvider.userId, secondSlug, { published: true });
  try {
    const slowBrief = await publishBrief(page, owner, "paid");
    const fastBrief = await publishBrief(page, owner, "barter", { signIn: false });
    const slowRequest = (await (await callApi("request.create", owner.token, {
      briefId: slowBrief, recipientUserId: firstProvider.userId,
    })).json()).request.id as string;
    const fastRequest = (await (await callApi("request.create", owner.token, {
      briefId: fastBrief, recipientUserId: secondProvider.userId,
    })).json()).request.id as string;
    expect([slowRequest, fastRequest, slowBrief, fastBrief].every((id) => /[0-9a-f-]{36}/i.test(id)), "both requests must be created").toBe(true);

    await page.route(actionMatches("brief.get"), async (route) => {
      // Only the brief behind the request the member is about to leave is held open.
      if (route.request().url().includes(slowBrief)) await new Promise((resolve) => setTimeout(resolve, 2500));
      await route.continue();
    });
    await page.goto("/talent/requests");
    await page.getByRole("tab", { name: "Sent" }).click();
    await page.getByRole("button", { name: new RegExp(`Profile for ${firstSlug}`) }).click();
    await expect(page.getByText("Loading this request…")).toBeVisible({ timeout: 20000 });
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: new RegExp(`Profile for ${secondSlug}`) }).click();
    await expect(page.getByRole("heading", { name: briefTitles.get(fastBrief)!, exact: true })).toBeVisible({ timeout: 20000 });
    await page.waitForTimeout(2600);
    await expect(page.getByRole("heading", { name: briefTitles.get(slowBrief)!, exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: briefTitles.get(fastBrief)!, exact: true })).toBeVisible();
  } finally {
    await cleanupFixtures([emails.staleOwner, emails.staleProvider, emails.staleProvider2]);
  }
});

// Two filter submits in a row: the earlier response must not arrive last and repaint the grid with
// rows that do not match the filter count shown beside them.
test("a stale discovery response cannot repaint a newer filter result", async ({ page }) => {
  const member = await fixture(emails.filterMember);
  const slowSlug = `${PREFIX}-slow-city`;
  const profileId = await seedProfile(member.userId, slowSlug, { published: true });
  const moved = await db.from("talent_profiles").update({ city: "Slowcity" }).eq("id", profileId);
  if (moved.error) throw moved.error;
  try {
    await page.route(actionMatches("profile.list"), async (route) => {
      if (new URL(route.request().url()).searchParams.get("city") === "Slowcity") {
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
      await route.continue();
    });
    await signInWithOtp(page, emails.filterMember);
    await page.goto("/talent/discover");
    await expect(page.getByRole("heading", { name: "Find the next collaborator" })).toBeVisible({ timeout: 20000 });
    await page.getByLabel(/City/).fill("Slowcity");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.getByLabel(/City/).fill("Zzznowhere");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page.getByText(/^0 profiles and 0 briefs match/)).toBeVisible({ timeout: 20000 });
    await page.waitForTimeout(2600);
    await expect(page.getByText(`Profile for ${slowSlug}`)).toHaveCount(0);
    await expect(page.getByText(/^0 profiles and 0 briefs match/)).toBeVisible();
  } finally {
    await cleanupFixtures([emails.filterMember]);
  }
});

// The member surfaces keep one live region each. A refusal has to interrupt a screen reader the way a
// validation does, so the tone travels with the text rather than restyling a success paragraph.
test("a refusal announces as an alert on every member surface", async ({ page }) => {
  const member = await fixture(emails.alertMember);
  await seedProfile(member.userId, `${PREFIX}-alert-member`, { published: true });
  try {
    await signInWithOtp(page, emails.alertMember);
    await page.route(actionMatches("privacy.exportRequest"), (route) =>
      route.fulfill(refusal(409, "deletion_pending", "Exports pause while deletion is scheduled.")));
    await page.goto("/talent/privacy");
    await page.getByRole("button", { name: "Request export" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /Exports pause while deletion is scheduled/ })).toBeVisible({ timeout: 20000 });
    await page.unroute(actionMatches("privacy.exportRequest"));

    await page.route(actionMatches("profile.upsert"), (route) =>
      route.fulfill(refusal(409, "slug_taken", "That profile address is already taken.")));
    await page.goto("/talent/profile/edit");
    await expect(page.getByRole("button", { name: "Save profile" })).toBeVisible({ timeout: 20000 });
    await page.getByRole("button", { name: "Save profile" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /That profile address is already taken/ })).toBeVisible({ timeout: 20000 });
    await page.unroute(actionMatches("profile.upsert"));
  } finally {
    await cleanupFixtures([emails.alertMember]);
  }
});

// The moderation queue announced an accepted decision as a failure whenever only the reload that
// follows it failed: the read shared the mutation's try, so the catch replaced "Verification case
// updated." with a red alert while the decided row stayed on screen. That is the state that invites a
// second privileged write — act() mints a fresh idempotency key per call — so the success has to
// survive, name the stale list, and never reach role="alert".
test("an accepted decision survives a failed queue refresh", async ({ page }) => {
  const moderator = await fixture(emails.refreshMod, { role: "moderator" });
  const subject = await fixture(emails.refreshSubject, { approved: false });
  const caseId = await seedVerificationCase(subject.userId);
  try {
    await signInWithOtp(page, emails.refreshMod);
    await page.goto("/talent/admin");
    const row = page.getByRole("button", { name: /^Verification case / }).first();
    await expect(row).toBeVisible({ timeout: 20000 });
    await row.click();
    await page.getByLabel(/Reason or resolution/).fill("Evidence reviewed for the refresh case.");
    await page.getByLabel(/Decision/).selectOption("approved");

    // Armed only after the form is filled, so the decision itself reaches the deployed function and
    // really lands; only the queue read that follows it is refused.
    await page.route(actionMatches("admin.queue.list"), (route) =>
      route.fulfill(refusal(503, "queue_unavailable", "The queue could not be reloaded.")));
    await page.getByRole("button", { name: "Apply decision" }).click();

    await expect(page.getByRole("status").filter({ hasText: /Verification case updated\. The queue could not be refreshed/ })).toBeVisible({ timeout: 20000 });
    await expect(page.getByRole("alert")).toHaveCount(0);

    // The refused read did not roll the decision back: the same queue, read without the intercept, no
    // longer offers the case, because verification only lists pending and rejected rows (admin.ts:47).
    await page.unroute(actionMatches("admin.queue.list"));
    const after = await callApi("admin.queue.list&queue=verification", moderator.token);
    const body = await after.json().catch(() => null) as { items?: Array<{ id: string }> } | null;
    expect(`${after.status}`, JSON.stringify(body)).toBe("200");
    expect((body?.items ?? []).map((item) => item.id), JSON.stringify(body)).not.toContain(caseId);
  } finally {
    await cleanupFixtures([emails.refreshMod, emails.refreshSubject]);
  }
});

function workRow(page: Page, title: string) {
  return page.getByRole("listitem").filter({ hasText: title });
}

async function workTitles(page: Page): Promise<string[]> {
  return page.locator("#my-work-list li h3").allInnerTexts();
}

// Before this panel the profile form was the only thing a member could edit, so work samples could only
// be recorded by a moderator. The panel has to add, order and remove a member's own samples through the
// RPCs and show the reviewer's decision on the row it belongs to — and the removal has to be real, which
// is checked by re-reading portfolio.list with the member's own token rather than trusting the DOM.
test("the my-work panel adds, orders and removes a member's own samples", async ({ page }) => {
  // The removal asks for confirmation, and Playwright dismisses dialogs unless the page is told otherwise.
  page.on("dialog", (dialog) => void dialog.accept());
  const member = await fixture(emails.workMember);
  const profileId = await seedProfile(member.userId, `${PREFIX}-work-member`);
  const anchor = "E2E anchor reel";
  const added = "E2E studio still";
  await seedPortfolioItem(profileId, { title: anchor, url: "https://example.com/e2e-anchor" });
  try {
    await signInWithOtp(page, emails.workMember);
    await page.goto("/talent/profile/edit");
    await expect(page.getByRole("heading", { name: "My work" })).toBeVisible({ timeout: 20000 });
    await expect(workRow(page, anchor)).toContainText("Approved", { timeout: 20000 });
    expect(await workTitles(page), "only the seeded sample is listed").toEqual([anchor]);

    await page.getByLabel("Link address").fill("https://example.com/e2e-studio-still");
    await page.getByLabel("Work title").fill(added);
    await page.getByLabel("What the work shows").fill("A still from a synthetic shoot.");
    await page.getByRole("checkbox", { name: /I have the rights to show this work/ }).check();
    await page.getByRole("button", { name: "Add link" }).click();

    await expect(workRow(page, added)).toContainText("Waiting on a moderator", { timeout: 20000 });
    expect(await workTitles(page), "a new sample joins after the ones already listed").toEqual([anchor, added]);

    await workRow(page, added).getByRole("button", { name: "Move up" }).click();
    await expect.poll(() => workTitles(page), { timeout: 20000 }).toEqual([added, anchor]);

    await workRow(page, added).getByRole("button", { name: "Remove" }).click();
    await expect.poll(() => workTitles(page), { timeout: 20000 }).toEqual([anchor]);

    const listed = await callApi(`portfolio.list&profile_id=${profileId}`, member.token);
    const body = await listed.json().catch(() => null) as { items?: Array<{ title: string }> } | null;
    expect(`${listed.status}`, JSON.stringify(body)).toBe("200");
    expect((body?.items ?? []).map((item) => item.title), JSON.stringify(body)).toEqual([anchor]);

    // A link sample has no file, so the row says so instead of offering a download the panel cannot sign.
    await expect(workRow(page, anchor)).toContainText("External link");
    await expectNoHorizontalOverflow(page);
  } finally {
    await cleanupFixtures([emails.workMember]);
  }
});

// The showcase round changed how a profile and the landing page present work, so these cases pin the parts
// that must survive a redesign: the credit strip is the profile's own taxonomy in billing order, only
// approved samples get a frame, and the layout a guest sees is labelled as a sample rather than a member.
test("a published profile presents as a one-sheet with its approved work framed", async ({ page }) => {
  await fixture(emails.sheetViewer);
  const subject = await fixture(emails.sheetSubject);
  const profileId = await seedProfile(subject.userId, `${PREFIX}-sheet`, { published: true });
  await seedPortfolioItem(profileId, { title: "E2E stage still", url: "https://example.com/e2e-stage" });
  await seedPortfolioItem(profileId, { title: "E2E held reel", url: "https://example.com/e2e-held", status: "pending" });
  try {
    await signInWithOtp(page, emails.sheetViewer);
    await page.goto(`/talent/profile/${profileId}`);
    await expect(page.getByRole("heading", { name: `Profile for ${PREFIX}-sheet`, exact: true })).toBeVisible({ timeout: 20000 });

    // CSS uppercases the strip, and innerText reports the rendered case, so the order is read from textContent.
    const credits = page.locator("header .billing");
    const strip = (await credits.textContent())?.split("·").map((entry) => entry.trim()) ?? [];
    expect(strip, "roles, then skills, then place, then languages").toEqual(["Actor", "Screen acting", "Mumbai", "English"]);

    // A link sample has no file behind it, so it reads as a page frame with the host link, not a player.
    await expect(page.locator(".work-rail [data-frame]")).toHaveCount(1, "only the approved sample is framed");
    await expect(page.locator(".work-rail [data-frame]")).toHaveAttribute("data-frame", "read");
    await expect(page.getByRole("link", { name: "Open the piece" })).toHaveAttribute("href", "https://example.com/e2e-stage");
    await expect(page.getByText("E2E held reel")).toHaveCount(0);
    // The member's own file is never offered to another viewer as a download they cannot sign.
    await expect(page.getByRole("button", { name: "Open the file" })).toHaveCount(0);

    await expectNoHorizontalOverflow(page);
    await expectNoAxeViolations(page);
  } finally {
    await cleanupFixtures([emails.sheetViewer, emails.sheetSubject]);
  }
});

test("@showcase the guest landing shows the one-sheet layout as a labelled sample", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/talent");
  await expect(page.getByText(/Sample layout/)).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole("region", { name: "Disciplines on the exchange" })).toBeVisible();
  const sheet = page.locator('section[aria-labelledby="sample-sheet-heading"]');
  await expect(sheet.getByRole("heading", { name: "This is the page a member publishes" })).toBeVisible();
  const frames = await page.locator(".work-rail [data-frame]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-frame")));
  expect(frames, "one frame of each kind, in clip → still → page order").toEqual(["reel", "still", "read"]);
  // The sheet is layout only: it links to no member, because a signed-out visitor cannot read profiles.
  await expect(sheet.getByRole("link")).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  await expectNoAxeViolations(page);
});
