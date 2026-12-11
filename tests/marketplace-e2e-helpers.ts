import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { expect, type Page } from "@playwright/test";

// This suite creates and hard-deletes auth users with the service role, so it has to know which project
// it is pointed at rather than falling through to a localhost default. A missing VITE_SUPABASE_URL used
// to mean "silently aim at 127.0.0.1:54321", and a stale one means every fixture delete lands on a
// project nobody chose. Both URLs must be named, and they must name the same host: reads from one
// project and deletes against another are how a shared test harness loses someone else's data.
const projectUrl = process.env.VITE_SUPABASE_URL;
const functionsUrl = process.env.MARKETPLACE_FUNCTIONS_URL;
if (!projectUrl || !functionsUrl) {
  throw new Error(
    "marketplace e2e refuses to run without VITE_SUPABASE_URL and MARKETPLACE_FUNCTIONS_URL: "
    + "the suite deletes auth users, so its target must be named explicitly.",
  );
}
export const base = functionsUrl;
export const supabaseUrl = projectUrl;
if (new URL(base).host !== new URL(supabaseUrl).host) {
  throw new Error(
    `marketplace e2e refuses to run: functions are read from ${new URL(base).host} but fixtures would be `
    + "deleted from " + `${new URL(supabaseUrl).host}. Point both at the same project.`,
  );
}
export const db: SupabaseClient = createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false },
});

export const PASSWORD = "Test-pass-2026!";

export type Fixture = { userId: string; email: string; token: string };

export async function fixture(email: string, options: { role?: "member" | "moderator" | "admin"; approved?: boolean; invited?: boolean } = {}): Promise<Fixture> {
  const { role = "member", approved = true, invited = true } = options;
  const created = await db.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
  if (created.error && created.error.code !== "email_exists") throw created.error;
  const userId =
    created.data?.user?.id ??
    (await db.auth.admin.listUsers()).data.users.find((user) => user.email === email)!.id;
  await db.from("marketplace_users").update({
    role,
    verification_status: approved ? "approved" : "pending",
    adult_attested_at: new Date().toISOString(),
    invited_at: invited ? new Date().toISOString() : null,
  }).eq("id", userId);
  // Sign in through a separate client so the user JWT never attaches to the service-role db client.
  const signIn = createClient(supabaseUrl, process.env.VITE_SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
  const session = await signIn.auth.signInWithPassword({ email, password: PASSWORD });
  if (session.error) throw session.error;
  return { userId, email, token: session.data.session!.access_token };
}

export async function cleanupFixture(email: string): Promise<boolean> {
  const users = await db.auth.admin.listUsers({ perPage: 500 });
  let deleted = false;
  for (const user of users.data.users) {
    if (user.email !== email) continue;
    // A participant cannot be hard-deleted once reviews, messages or requests exist: those FKs are
    // RESTRICT on purpose, because the product's own erasure path anonymizes and bans rather than
    // deleting rows. Retiring the fixture instead takes it out of every pool the other suites sort
    // against, then attempts the delete so light fixtures still disappear.
    await db.from("talent_profiles").update({ visibility: "private", updated_at: new Date(0).toISOString() }).eq("user_id", user.id);
    await db.from("briefs").update({ status: "closed", visibility: "invite_only" }).eq("owner_id", user.id);
    await db.from("marketplace_users").update({ role: "member", verification_status: "rejected" }).eq("id", user.id);
    const result = await db.auth.admin.deleteUser(user.id);
    deleted = !result.error;
  }
  return deleted;
}

export async function cleanupFixtures(emails: string[]): Promise<void> {
  for (const email of emails) await cleanupFixture(email);
}

export async function seedProfile(userId: string, slug: string, options: { published?: boolean } = {}): Promise<string> {
  const inserted = await db.from("talent_profiles").insert({
    user_id: userId,
    slug,
    headline: `Profile for ${slug}`,
    bio: "E2E fixture profile.",
    city: "Mumbai",
    languages: ["English"],
    collaboration_modes: ["paid", "barter"],
    availability: "Weekends",
    availability_status: "available",
    visibility: options.published ? "public" : "private",
  }).select("id").single();
  if (inserted.error) throw inserted.error;
  // The eligibility RPC requires a role and a skill match, so the fixture carries the same
  // first taxonomy entries the brief composer selects.
  const role = await db.from("profile_roles").insert({ profile_id: inserted.data.id, role_id: "actor" });
  if (role.error) throw role.error;
  const skill = await db.from("profile_skills").insert({ profile_id: inserted.data.id, skill_id: "actor-screen" });
  if (skill.error) throw skill.error;
  return inserted.data.id;
}

// A pending case is the only state the verification queue lists, and the table's own check
// constraint forbids reviewer columns in it, so the insert carries nothing but the subject.
export async function seedVerificationCase(userId: string): Promise<string> {
  const inserted = await db.from("verification_cases").insert({ user_id: userId }).select("id").single();
  if (inserted.error) throw inserted.error;
  return inserted.data.id;
}

export async function seedPortfolioItem(
  profileId: string,
  options: { title?: string; url?: string; status?: "pending" | "approved" | "rejected" } = {},
): Promise<string> {
  const inserted = await db.from("portfolio_items").insert({
    profile_id: profileId,
    kind: "link",
    external_url: options.url ?? "https://example.com/e2e-reel",
    title: options.title ?? "E2E demo reel",
    description: "Synthetic fixture only.",
    rights_declared_at: new Date().toISOString(),
    moderation_status: options.status ?? "approved",
  }).select("id").single();
  if (inserted.error) throw inserted.error;
  return inserted.data.id as string;
}

export async function callApi(action: string, token: string, body?: unknown): Promise<Response> {
  return fetch(`${base}?action=${action}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function signInWithOtp(page: Page, email: string): Promise<void> {
  // The code is read from admin.generateLink below, never from an inbox, so a real /auth/v1/otp round
  // trip only proves the hosted mailer accepted a message it does not need to deliver. The built-in
  // sender allows 2 sends per hour against the 19 a run needs, which made the suite unrunnable on
  // demand; the send response is answered locally instead. Verification below still goes to the real
  // GoTrue with the real generated token, so the session and every role claim stay genuine.
  const otpEndpoint = (url: URL) => url.pathname.endsWith("/auth/v1/otp");
  await page.route(otpEndpoint, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ user: null, session: null, message_id: "e2e-transport-stub" }),
  }));
  await page.goto("/talent/auth");
  await page.getByLabel("Email").fill(email);
  // The gate rejects the request until the adult attestation is ticked, so tick it before clicking.
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Email me a code" }).click();
  await page.getByLabel("One-time code").waitFor({ state: "visible", timeout: 15000 });
  await page.unroute(otpEndpoint);
  const otp = await db.auth.admin.generateLink({ type: "magiclink", email });
  if (otp.error) throw otp.error;
  const token = otp.data.properties.email_otp;
  await page.getByLabel("One-time code").fill(token);
  await page.getByRole("button", { name: "Verify code" }).click();
  await expect(page.getByRole("status")).toContainText("Signed in", { timeout: 20000 });
}

export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth > window.innerWidth,
    body: document.body.scrollWidth > window.innerWidth,
  }));
  expect(overflow, JSON.stringify(overflow)).toEqual({ doc: false, body: false });
}
