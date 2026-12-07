import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createServer } from "vite";
import {
  authenticatedDb, base, call, createPublicProfile, db, directRpc, expectError, fetchWithGatewayRetry,
  finalResidueSweep, get, hostedCase, linkedQuery, linkedQueryAsync, payload, seedProfileLinks, serviceUpload, user,
} from "./marketplace-test-helpers.mjs";

const vite = await createServer({ logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
const { privacyDeletionInputSchema } = await vite.ssrLoadModule("/marketplace/schemas.ts");
after(() => vite.close());

const ul = (ids) => ids.length ? ids.map((id) => `'${id}'::uuid`).join(",") : "null::uuid";

// Task 11A owns privacy_exports, content_takedowns, moderator_message_access, the exports-private
// objects it uploads, and the jobs and audit rows its own RPCs write. The shared cleanup cannot see
// the three new tables, and privacy_exports restricts on its membership, so an unpurged row makes the
// shared Auth deletion fail loudly rather than silently.
async function purgePrivacy({ users = [], cases = [], grants = [], exports = [], takedowns = [], profiles = [], briefs = [] }) {
  // Before 0010_privacy.sql is applied these three tables do not exist, and the RED evidence has to
  // show the missing behaviour rather than a cleanup error, so the purge quietly steps over them.
  if (await privacyTablesExist()) await purgePrivacyRows({ users, cases, grants, exports, takedowns, profiles, briefs });
}

let privacyTablesPresent = null;
async function privacyTablesExist() {
  if (privacyTablesPresent === null) {
    const probe = await db.from("privacy_exports").select("id").limit(1);
    privacyTablesPresent = !probe.error || probe.error.code !== "PGRST205";
  }
  return privacyTablesPresent;
}

async function purgePrivacyRows({ users, cases, grants, exports, takedowns, profiles, briefs }) {
  const grantScope = users.length ? `moderator_id in (${ul(users)}) or created_by in (${ul(users)}) or case_id in (${ul(cases)})` : "false";
  const reportJobKeys = cases.map((id) => ` or dedupe_key like 'report_received:${id}:%'`).join("");
  // moderation_cases.reporter_id is ON DELETE SET NULL (0009_trust.sql:51), so deleting the synthetic
  // auth user leaves the case row behind, and the shared residue sweep does not count this table.
  // report.create also writes actor-keyed audit and analytics rows plus one notification job per active
  // moderator, none of which the request-keyed shared cleanup can reach, so all of it is removed here
  // exactly as the trust suite removes its own.
  const outcome = await linkedQueryAsync(`
    delete from public.moderator_message_access where ${grantScope};
    delete from public.moderation_cases where reporter_id in (${ul(users)})${cases.length ? ` or id in (${ul(cases)})` : ""};
    delete from public.content_takedowns where created_by in (${ul(users)}) or restored_by in (${ul(users)}) or subject_id in (${ul(takedowns)});
    delete from public.privacy_exports where user_id in (${ul(users)}) or id in (${ul(exports)});
    delete from public.jobs where dedupe_key like 'privacy_export:%' or dedupe_key like 'account_finalize:%'
      or dedupe_key like 'storage_delete:exports-private:%' or dedupe_key like 'content_takedown:%'
      or dedupe_key like 'message_grant:%' or dedupe_key like 'message_grant_revoke:%'${reportJobKeys};
    delete from public.analytics_events where actor_id in (${ul(users)});
    delete from public.audit_events where actor_id in (${ul(users)});
    update public.messages set redacted_at = null, redacted_by = null, redaction_reason = null
      where redacted_by in (${ul(users)}) or redacted_at is not null and conversation_id in (
        select c.id from public.conversations c join public.requests r on r.id = c.request_id
        where r.sender_id in (${ul(users)}) or r.recipient_user_id in (${ul(users)}));
    update public.marketplace_users set deletion_requested_at = null, deletion_completed_at = null, sessions_revoked_at = null
      where id in (${ul(users)});
    update public.talent_profiles set visibility = 'public', updated_at = now() where id in (${ul(profiles)});
    update public.briefs set status = 'published', updated_at = now() where id in (${ul(briefs)});
    -- Scoped to this case's own profiles: a table-wide flip would also re-approve work a moderator
    -- hid outside this run, which is the one thing the shared hosted DB must not lose.
    update public.portfolio_items set moderation_status = 'approved', updated_at = now()
      where moderation_status = 'hidden' and profile_id in (${ul(profiles)});
  `);
  if (outcome.status !== 0) throw new Error(`Synthetic privacy cleanup failed: ${(outcome.stderr || outcome.stdout).slice(0, 400)}`);
}

const futureDeadline = () => new Date(Date.now() + 30 * 86_400_000).toISOString();
const skillTerms = () => ({
  deliverables: [], deadlines: [futureDeadline()], revisionLimit: 0, usageRights: "Learning only",
  attribution: "No credit required", cancellationTerms: "Cancel any time before coaching starts",
  skillExchange: {
    learningObjective: "Improve audition technique", timeCommitment: "45 minutes",
    feedbackFormat: "Recorded notes", noProductionDeliverable: true,
  },
});

async function publishedBrief(ownerId) {
  const { data, error } = await db.from("briefs").insert({
    owner_id: ownerId, title: "Synthetic narration", description: "Narrate a synthetic documentary.",
    role_ids: ["voice-over-reader"], skill_ids: ["narrator-documentary"], deliverables: "One clean recording.",
    acceptance_criteria: "Clear audio.", deadline: "2099-12-31", city: "Hyderabad", remote: true,
    languages: ["English"], collaboration_mode: "skill_exchange", reciprocal_deliverable: null,
    budget_min: null, budget_max: null, currency: null, payment_channel: null,
    usage_rights: "Synthetic documentary", attribution: "Synthetic credit", revision_limit: 0,
    cancellation_terms: "Cancel before work begins.", visibility: "verified", status: "published",
  }).select("*").single();
  assert.equal(error, null);
  return data;
}

async function newProvider() {
  const provider = await user();
  const profile = await createPublicProfile(provider.id, {
    languages: ["English", "Hindi"], collaboration_modes: ["skill_exchange", "barter", "paid"],
  });
  // request.create ends on marketplace_provider_ineligibility (0007_collaboration.sql:300), so the
  // provider has to carry the brief's own role and skill links before any collaboration can open.
  await seedProfileLinks(profile.id, { roleIds: ["voice-over-reader"], skillIds: ["narrator-documentary"] });
  return Object.assign(provider, { profile });
}

// Reaches the status the privacy rules care about through the real Task 10 path, never a direct
// requests update. Accept only lands on agreement_pending, so a disputed fixture has to collect both
// agreement signatures first: the second one is what makes the request active, and open_dispute is
// only legal from active or submitted.
async function pairFixture({ sender, recipient, stage = "active" } = {}) {
  sender ??= await user();
  recipient ??= await newProvider();
  const brief = await publishedBrief(sender.id);
  const created = await payload(await call("request.create", sender.token, { briefId: brief.id, recipientUserId: recipient.id }));
  const accepted = await payload(await call("request.transition", recipient.token,
    { requestId: created.request.id, action: "accept", expectedVersion: created.request.version }));
  if (stage === "active") return { sender, recipient, brief, request: accepted.request };
  const terms = skillTerms();
  const first = await payload(await call("agreement.sign", sender.token, { requestId: created.request.id, expectedVersion: accepted.request.version, terms }));
  const signed = await payload(await call("agreement.sign", recipient.token, { requestId: created.request.id, expectedVersion: first.requestVersion, terms }));
  assert.equal(signed.requestVersion, first.requestVersion + 1);
  const disputed = await payload(await call("request.transition", sender.token,
    { requestId: created.request.id, action: "open_dispute", expectedVersion: signed.requestVersion }));
  assert.equal(disputed.request.status, "disputed");
  return { sender, recipient, brief, request: disputed.request };
}

// A privacy fixture needs to sign in a second time, so it keeps the credentials the shared
// user() helper generates and re-uses the client it already authenticated once.
async function privacyMember(overrides = {}) {
  return user(overrides);
}

async function freshSession(member) {
  const signed = await member.client.auth.signInWithPassword({ email: member.email, password: member.password });
  assert.equal(signed.error, null, "a fresh synthetic session must be created");
  return signed.data.session.access_token;
}

async function exportRow(id) {
  const { data, error } = await db.from("privacy_exports").select("*").eq("id", id).single();
  assert.equal(error, null);
  return data;
}

// Every caller passes a dedupe-key prefix (account_finalize:<user>:, message_grant:<grant>:), and
// SQL LIKE only matches a prefix when the pattern carries the wildcard, so it is added here once
// rather than repeated at each call site.
async function jobsMatching(fragment) {
  const { data, error } = await db.from("jobs").select("id,type,status,payload,dedupe_key,available_at").like("dedupe_key", `${fragment}%`);
  assert.equal(error, null);
  return data ?? [];
}

async function markExportReady(exportId, owner) {
  const path = `${owner.id}/${randomUUID()}.json`;
  await serviceUpload(owner.id, "exports-private", path, {
    mimeType: "application/json", bytes: Buffer.from(JSON.stringify({ accountId: owner.id })),
  });
  const { error } = await db.from("privacy_exports")
    .update({ status: "ready", storage_path: path, expires_at: new Date(Date.now() + 3600_000).toISOString(), completed_at: new Date().toISOString() })
    .eq("id", exportId);
  assert.equal(error, null);
  return path;
}

hostedCase("privacy actions refuse unauthenticated callers", async () => {
  for (const [action, method] of [
    ["privacy.session", "GET"], ["privacy.exportStatus", "GET"], ["privacy.exportDownload&export_id=" + randomUUID(), "GET"],
    ["privacy.exportRequest", "POST"], ["privacy.deletionRequest", "POST"], ["privacy.deletionCancel", "POST"],
  ]) {
    const response = await fetchWithGatewayRetry(`${base}?action=${action}`, {
      method, headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: method === "POST" ? JSON.stringify({ confirmation: "nobody@example.invalid" }) : undefined,
    });
    assert.equal(response.status, 401, `${action} must require authentication`);
    assert.equal((await payload(response)).error.code, "unauthorized");
  }
});

hostedCase("privacy and moderation records deny direct reads to a signed-in member", async () => {
  const member = await privacyMember();
  const client = authenticatedDb(member.token);
  for (const table of ["privacy_exports", "content_takedowns", "moderator_message_access", "reviews",
    "review_versions", "review_corrections", "moderation_cases", "agreements", "submissions", "submission_files"]) {
    const read = await client.from(table).select("*").limit(1);
    // 42501 specifically: a missing table (42P01) must not be mistaken for the denial.
    assert.equal(read.error?.code, "42501", `${table} must be permission-denied, not merely unreadable`);
    assert.equal(read.data, null);
    // DEFAULT VALUES rather than a named column: review_versions.id is a GENERATED ALWAYS identity,
    // and an explicit value is rejected in parse analysis (428C9) before the executor ever reaches
    // the privilege check, which would hide the denial this case exists to prove.
    const write = await client.from(table).insert({});
    assert.equal(write.error?.code, "42501", `${table} must not be writable by a member`);
  }
  await purgePrivacy({ users: [member.id] });
});

hostedCase("an open collaboration blocks a deletion request and leaves the account untouched", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const fixture = await pairFixture({ stage: "active" });
    track.users.push(fixture.sender.id, fixture.recipient.id);
    track.briefs.push(fixture.brief.id);
    const response = await call("privacy.deletionRequest", fixture.sender.token, { confirmation: fixture.sender.email });
    await expectError(response, 409, "active_collaboration", await JSON.stringify(await response.clone().json()));
    const { data, error } = await db.from("marketplace_users").select("deletion_requested_at,sessions_revoked_at").eq("id", fixture.sender.id).single();
    assert.equal(error, null);
    assert.equal(data.deletion_requested_at, null, "a refused deletion request must not start the grace window");
    assert.equal(data.sessions_revoked_at, null, "a refused deletion request must not revoke sessions");
    assert.equal((await call("session", fixture.sender.token)).status, 200, "the account stays usable after the refusal");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("a pending deletion locks marketplace entry while a fresh session keeps the privacy shell", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const member = await privacyMember();
    track.users.push(member.id);
    const requested = await call("privacy.deletionRequest", member.token, { confirmation: member.email });
    assert.equal(requested.status, 202, await JSON.stringify(await requested.clone().json()));
    const body = await payload(requested);
    assert.ok(body.deletionRequestedAt);
    assert.equal(new Date(body.graceEndsAt).getTime() - new Date(body.deletionRequestedAt).getTime(), 7 * 86_400_000);

    assert.equal((await call("session", member.token)).status, 401, "the pre-deletion session is dead");
    assert.equal((await call("privacy.session", member.token)).status, 401, "the privacy shell cannot revive a killed session");
    assert.equal((await call("privacy.exportRequest", member.token, {})).status, 401);

    const freshToken = await freshSession(member);
    const shell = await call("privacy.session", freshToken);
    assert.equal(shell.status, 200, "privacy.session must answer a fresh session on a pending-deletion account");
    assert.equal((await payload(shell)).user.deletionRequestedAt, body.deletionRequestedAt);
    await expectError(await call("privacy.exportRequest", freshToken, {}), 403, "account_unavailable");
    assert.equal((await expectError(await call("message.send", freshToken, { requestId: randomUUID(), clientMessageId: randomUUID(), body: "x" }), 403, "account_unavailable")).error.code, "account_unavailable");

    const cancelled = await call("privacy.deletionCancel", freshToken, {});
    assert.equal(cancelled.status, 200, await JSON.stringify(await cancelled.clone().json()));
    const { data: afterCancel } = await db.from("marketplace_users").select("deletion_requested_at,sessions_revoked_at").eq("id", member.id).single();
    assert.equal(afterCancel.deletion_requested_at, null);
    assert.ok(afterCancel.sessions_revoked_at, "cancelling keeps the revocation of the pre-deletion sessions");
    await expectError(await call("privacy.deletionCancel", freshToken, {}), 404, "not_found", "a second cancel has nothing to cancel");
    assert.equal((await call("session", freshToken)).status, 200, "a cancelled account reads its session again");
    assert.equal((await call("session", member.token)).status, 401);
    assert.equal((await call("privacy.deletionRequest", member.token, { confirmation: member.email })).status, 401, "the stale token cannot restart deletion");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("deletion demands the account email case-insensitively and cancels only inside the grace window", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const member = await privacyMember();
    track.users.push(member.id);
    // A malformed address never reaches the comparison, so it is a body validation failure; a
    // well-formed address that is not this account's is the confirmation mismatch. Casing is not a
    // mismatch: Supabase stores auth.users.email lowercased, so a member who capitalises the address
    // on the most irreversible action in the product must still be accepted.
    for (const [confirmation, code] of [
      ["", "validation_failed"], ["  ", "validation_failed"], ["a @example.invalid", "validation_failed"],
      [`${member.email.replace("@", " @")}`, "validation_failed"],
      ["someone.else@example.invalid", "confirmation_mismatch"],
    ]) {
      const response = await call("privacy.deletionRequest", member.token, { confirmation });
      await expectError(response, 422, code, `confirmation ${JSON.stringify(confirmation)}`);
    }
    const { data: untouched } = await db.from("marketplace_users").select("deletion_requested_at").eq("id", member.id).single();
    assert.equal(untouched.deletion_requested_at, null);
    await expectError(await call("privacy.deletionCancel", member.token, {}), 404, "not_found", "there is no pending deletion to cancel");

    assert.equal((await call("privacy.deletionRequest", member.token, { confirmation: member.email.toUpperCase() })).status, 202,
      "the confirmation is case-insensitive");
    const midToken = await freshSession(member);
    assert.equal((await call("privacy.deletionCancel", midToken, {})).status, 200, "the capitalised confirmation opened a live request");
    assert.equal((await call("privacy.deletionRequest", midToken, { confirmation: member.email })).status, 202);
    const backdated = await linkedQueryAsync(`update public.marketplace_users set deletion_requested_at = now() - interval '8 days' where id = '${member.id}';`);
    assert.equal(backdated.status, 0);
    const freshToken = await freshSession(member);
    await expectError(await call("privacy.deletionCancel", freshToken, {}), 409, "deletion_grace", "the window must close");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("an export request is single-flight, queued, and listed back to its owner", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const member = await privacyMember();
    track.users.push(member.id);
    const firstKey = randomUUID();
    const first = await call("privacy.exportRequest", member.token, {}, firstKey);
    assert.equal(first.status, 202, await JSON.stringify(await first.clone().json()));
    const accepted = await payload(first);
    const exportId = accepted.export.id;
    track.exports.push(exportId);
    assert.equal(accepted.export.status, "pending");
    assert.equal("storagePath" in accepted.export, false, "the mapper never leaks a storage path");
    const row = await exportRow(exportId);
    assert.equal(row.user_id, member.id);
    assert.equal(row.status, "pending");
    assert.match(row.storage_path, new RegExp(`^${member.id}/`));
    assert.equal((await jobsMatching(`privacy_export:${exportId}`)).length, 1);
    const queued = (await jobsMatching(`privacy_export:${exportId}`))[0];
    assert.equal(queued.type, "privacy_export");
    assert.equal(queued.payload.exportId, exportId);

    // The same Idempotency-Key replays the first answer; a different key is a genuinely new
    // request, and that one has to be refused while the first export is still live.
    const replay = await payload(await call("privacy.exportRequest", member.token, {}, firstKey));
    assert.equal(replay.export.id, exportId, "a replay returns the original export, never a second one");
    const second = await call("privacy.exportRequest", member.token, {});
    assert.equal(second.status, 409, "a second live export is refused while the first is pending");
    assert.equal((await payload(second)).error.code, "export_pending");
    assert.equal((await jobsMatching(`privacy_export:${exportId}`)).length, 1, "the refusal must not queue a second job");

    const listed = await payload(await get(`privacy.exportStatus`, member.token));
    assert.equal(listed.exports.length, 1);
    assert.equal(listed.exports[0].id, exportId);
    assert.equal("storagePath" in listed.exports[0], false);
    const one = await payload(await get(`privacy.exportStatus&export_id=${exportId}`, member.token));
    assert.equal(one.export.id, exportId);

    const stranger = await privacyMember();
    track.users.push(stranger.id);
    await expectError(await get(`privacy.exportStatus&export_id=${exportId}`, stranger.token), 404, "export_not_found");
    await expectError(await get(`privacy.exportStatus&export_id=not-a-uuid`, member.token), 422, "export_id_required");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("an export download is owner-only, ready-only, and refused once expired", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const owner = await privacyMember();
    const other = await privacyMember();
    track.users.push(owner.id, other.id);
    const exportId = (await payload(await call("privacy.exportRequest", owner.token, {}))).export.id;
    track.exports.push(exportId);
    await expectError(await get(`privacy.exportDownload&export_id=${exportId}`, owner.token), 404, "export_not_ready",
      "a pending export must not sign a url");

    const path = await markExportReady(exportId, owner);
    const mine = await get(`privacy.exportDownload&export_id=${exportId}`, owner.token);
    assert.equal(mine.status, 200, await JSON.stringify(await mine.clone().json()));
    const signed = await payload(mine);
    assert.ok(signed.url.includes("exports-private"), "the url points at the private export bucket");
    // Storage keeps the object path readable in the sign URL, so compare after decoding rather
    // than assuming the separators get percent-encoded.
    assert.ok(decodeURIComponent(signed.url).includes(path));
    assert.equal(signed.expiresIn, 300);
    const fetched = await fetch(signed.url);
    assert.equal(fetched.status, 200, "the signed url must actually serve the object");
    await fetched.body?.cancel();

    await expectError(await get(`privacy.exportDownload&export_id=${exportId}`, other.token), 404, "export_not_found",
      "another member must not resolve the export at all");
    // A minute, not a second, in the past: the row is written by this machine and read by the database,
    // so a one-second margin is spent before the rule is ever exercised if the two clocks disagree.
    const { error: expireError } = await db.from("privacy_exports").update({ expires_at: new Date(Date.now() - 60_000).toISOString() }).eq("id", exportId);
    assert.equal(expireError, null);
    await expectError(await get(`privacy.exportDownload&export_id=${exportId}`, owner.token), 404, "export_not_ready",
      "an owner cannot download past the expiry");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("a deletion request expires live exports and schedules both storage and account work", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const member = await privacyMember();
    track.users.push(member.id);
    const exportId = (await payload(await call("privacy.exportRequest", member.token, {}))).export.id;
    track.exports.push(exportId);
    const path = await markExportReady(exportId, member);
    assert.equal((await get(`privacy.exportDownload&export_id=${exportId}`, member.token)).status, 200);

    const beforeDelete = await exportRow(exportId);
    assert.equal((await call("privacy.deletionRequest", member.token, { confirmation: member.email })).status, 202);
    const row = await exportRow(exportId);
    assert.equal(row.status, "expired");
    assert.ok(row.completed_at);
    // The deadline has to land on the database's own clock. Reading it against this machine's
    // Date.now() measures the offset between two hosts instead of the privacy rule, and the round-18
    // focused RED run failed exactly there (t11a-r18-privacy-red.log:70, `false !== true`) with the
    // write itself intact: 0010_privacy.sql:245 sets status, expires_at and completed_at in one
    // statement, and the two assertions above already prove that statement ran.
    const [stamp] = linkedQuery(`select floor(extract(epoch from (now() - expires_at)) * 1000) as db_lag_ms,
      expires_at < '${beforeDelete.expires_at}'::timestamptz as restamped
      from public.privacy_exports where id = '${exportId}';`);
    console.log(`export deadline probe: ${JSON.stringify(stamp)} against the fixture deadline ${beforeDelete.expires_at}`);
    assert.ok(stamp, "the deadline probe must return the export row");
    assert.equal(stamp.restamped, true, `the deadline must move off the +1h fixture value: ${JSON.stringify(stamp)}`);
    assert.ok(Number(stamp.db_lag_ms) >= 0 && Number(stamp.db_lag_ms) < 600_000,
      `the deadline must sit on the database clock, got ${JSON.stringify(stamp)}`);
    await expectError(await get(`privacy.exportDownload&export_id=${exportId}`, await freshSession(member)), 404, "export_not_ready");

    const deletes = await jobsMatching(`storage_delete:exports-private:${path}`);
    assert.equal(deletes.length, 1, "the export object must be scheduled for deletion once");
    assert.equal(deletes[0].type, "storage_delete");
    const finalize = await jobsMatching(`account_finalize:${member.id}:`);
    assert.equal(finalize.length, 1);
    assert.equal(finalize[0].type, "account_finalize");
    assert.equal(finalize[0].payload.userId, member.id);
    assert.ok(new Date(finalize[0].payload.notBefore).getTime() > Date.now() + 6 * 86_400_000, "finalization is gated seven days out");
    assert.ok(new Date(finalize[0].available_at ?? finalize[0].payload.notBefore).getTime() > Date.now());

    const { data: profileRow } = await db.from("talent_profiles").select("visibility").eq("user_id", member.id).maybeSingle();
    if (profileRow) assert.equal(profileRow.visibility, "private", "a pending deletion leaves discovery");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("a takedown hides content and a restore puts the previous state back", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const moderator = await privacyMember({ role: "moderator" });
    const owner = await newProvider();
    track.users.push(moderator.id, owner.id);
    track.profiles.push(owner.profile.id);
    const brief = await publishedBrief(owner.id);
    track.briefs.push(brief.id);
    const { data: item, error: itemError } = await db.from("portfolio_items").insert({
      profile_id: owner.profile.id, kind: "link", external_url: `https://example.invalid/${randomUUID()}`,
      title: "Synthetic work sample", rights_declared_at: new Date().toISOString(), moderation_status: "approved",
    }).select("id").single();
    assert.equal(itemError, null);

    const hidden = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "hide", reason: "Repeated rule breaches" });
    assert.equal(hidden.error, null, JSON.stringify(hidden.error));
    assert.equal(hidden.data.status, 200);
    // These RPCs are only reachable directly until Task 12 mounts their routes, so the body is the
    // raw row in snake_case rather than a camelCase mapped record.
    assert.equal(hidden.data.body.takedown.previous_state.visibility, "public");
    assert.equal(hidden.data.body.takedown.action, "hide");
    track.takedowns.push(hidden.data.body.takedown.id);
    assert.equal((await (await db.from("talent_profiles").select("visibility").eq("id", owner.profile.id).single())).data.visibility, "private");

    const notified = await jobsMatching(`content_takedown:${hidden.data.body.takedown.id}`);
    assert.equal(notified.length, 1, "the owner is notified once per takedown");
    assert.equal(notified[0].payload.userId, owner.id);

    const twice = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "hide", reason: "Again" });
    assert.equal(twice.error?.message.split(":")[0], "already_hidden", JSON.stringify(twice.error));

    // Restoring first keeps an approved work sample on the profile, which the restore gate requires.
    const restored = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "restore", reason: "Appeal upheld" });
    assert.equal(restored.error, null, JSON.stringify(restored.error));
    assert.ok(restored.data.body.takedown.restored_at);
    assert.equal(restored.data.body.takedown.restored_by, moderator.id);
    assert.equal((await (await db.from("talent_profiles").select("visibility").eq("id", owner.profile.id).single())).data.visibility, "public");
    const restoreAgain = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "restore", reason: "Restore twice" });
    assert.equal(restoreAgain.error?.message.split(":")[0], "not_found", "restoring twice reports there is nothing active");

    const briefHidden = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "brief", subjectId: brief.id, action: "hide", reason: "Unsafe brief terms" });
    assert.equal(briefHidden.error, null, JSON.stringify(briefHidden.error));
    assert.equal((await (await db.from("briefs").select("status").eq("id", brief.id).single())).data.status, "closed");
    const itemHidden = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "portfolio_item", subjectId: item.id, action: "hide", reason: "Rights not cleared" });
    assert.equal(itemHidden.error, null, JSON.stringify(itemHidden.error));
    assert.equal(itemHidden.data.body.takedown.previous_state.moderationStatus, "approved");
    assert.equal((await (await db.from("portfolio_items").select("moderation_status").eq("id", item.id).single())).data.moderation_status, "hidden");

    const briefRestored = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "brief", subjectId: brief.id, action: "restore", reason: "Terms clarified" });
    assert.equal(briefRestored.error, null, JSON.stringify(briefRestored.error));
    assert.equal((await (await db.from("briefs").select("status").eq("id", brief.id).single())).data.status, "published");
    // Each subject keeps its own record, so restoring the brief leaves the hidden item hidden.
    assert.equal((await (await db.from("portfolio_items").select("moderation_status").eq("id", item.id).single())).data.moderation_status, "hidden");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("a taken-down profile cannot be republished by its owner until the takedown is restored", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const moderator = await privacyMember({ role: "moderator" });
    const owner = await newProvider();
    track.users.push(moderator.id, owner.id);
    track.profiles.push(owner.profile.id);
    // Both the restore gate (0010_privacy.sql:356) and the publish gate (0004:273) demand a live
    // approved work sample, so the fixture carries one that this takedown does not touch.
    const { error: itemError } = await db.from("portfolio_items").insert({
      profile_id: owner.profile.id, kind: "link", external_url: `https://example.invalid/${randomUUID()}`,
      title: "Synthetic work sample", rights_declared_at: new Date().toISOString(), moderation_status: "approved",
    });
    assert.equal(itemError, null);
    const hidden = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "hide", reason: "Impersonation report" });
    assert.equal(hidden.error, null, JSON.stringify(hidden.error));
    track.takedowns.push(hidden.data.body.takedown.id);
    assert.equal((await (await db.from("talent_profiles").select("visibility").eq("id", owner.profile.id).single())).data.visibility, "private");

    // Hiding a profile as 'private' only holds while the publish path respects it: otherwise the
    // owner's own publish reverses the moderator silently, and the still-active record then refuses
    // to hide the profile again.
    await expectError(await call("profile.publish", owner.token, { profileId: owner.profile.id }), 403, "forbidden",
      "an owner cannot republish a profile that is under an active takedown");
    assert.equal((await (await db.from("talent_profiles").select("visibility").eq("id", owner.profile.id).single())).data.visibility, "private");

    const restored = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "restore", reason: "Appeal upheld" });
    assert.equal(restored.error, null, JSON.stringify(restored.error));
    assert.equal((await call("profile.publish", owner.token, { profileId: owner.profile.id })).status, 200,
      "once the takedown is closed the owner publishes normally again");
  } finally {
    await purgePrivacy(track);
  }
});

// The finalize scrub must anonymise the record, not disarm it: previous_state only ever holds the
// enum snapshot the restore path casts back (0010_privacy.sql:400-419), so clearing it leaves an
// active takedown that can never be lifted and an audit row that no longer describes its own effect.
hostedCase("a takedown stays liftable after the moderator who created it deletes their account", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const moderator = await privacyMember({ role: "moderator" });
    const admin = await privacyMember({ role: "admin" });
    const owner = await newProvider();
    track.users.push(moderator.id, admin.id, owner.id);
    track.profiles.push(owner.profile.id);
    const { error: itemError } = await db.from("portfolio_items").insert({
      profile_id: owner.profile.id, kind: "link", external_url: `https://example.invalid/${randomUUID()}`,
      title: "Synthetic work sample", rights_declared_at: new Date().toISOString(), moderation_status: "approved",
    });
    assert.equal(itemError, null);
    const hidden = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "hide", reason: "Impersonation report" });
    assert.equal(hidden.error, null, JSON.stringify(hidden.error));
    const takedownId = hidden.data.body.takedown.id;
    track.takedowns.push(takedownId);

    assert.equal((await call("privacy.deletionRequest", moderator.token, { confirmation: moderator.email })).status, 202);
    const backdated = await linkedQueryAsync(`update public.marketplace_users set deletion_requested_at = now() - interval '8 days' where id = '${moderator.id}';`);
    assert.equal(backdated.status, 0);
    const finalized = await directRpc("marketplace_account_deletion_finalize", moderator.id, {});
    assert.equal(finalized.error, null, JSON.stringify(finalized.error));

    const { data: scrubbed, error: scrubError } = await db.from("content_takedowns")
      .select("reason,previous_state,restored_at").eq("id", takedownId).single();
    assert.equal(scrubError, null);
    assert.equal(scrubbed.reason, "Deleted account", "the deleted moderator's reason text is erased");
    assert.equal(scrubbed.previous_state.visibility, "public",
      "the snapshot the restore casts back survives the scrub");
    assert.equal(scrubbed.restored_at, null, "the scrub leaves the takedown active");

    const restored = await directRpc("marketplace_content_takedown", admin.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "restore", reason: "Appeal upheld" });
    assert.equal(restored.error, null, JSON.stringify(restored.error));
    assert.equal((await (await db.from("talent_profiles").select("visibility").eq("id", owner.profile.id).single())).data.visibility, "public");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("takedown is moderator-only and rejects unsupported subjects and reasons", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const member = await privacyMember();
    const moderator = await privacyMember({ role: "moderator" });
    const unverified = await privacyMember({ role: "moderator", approved: false });
    const admin = await privacyMember({ role: "admin" });
    track.users.push(member.id, moderator.id, unverified.id, admin.id);
    const owner = await newProvider();
    track.users.push(owner.id);
    track.profiles.push(owner.profile.id);

    const denied = await directRpc("marketplace_content_takedown", member.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "hide", reason: "Not a moderator" });
    assert.equal(denied.error?.message.startsWith("forbidden:"), true, JSON.stringify(denied.error));
    const gateDenied = await directRpc("marketplace_content_takedown", unverified.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "hide", reason: "Verification is incomplete" });
    assert.equal(gateDenied.error?.message.startsWith("verification_required:"), true, JSON.stringify(gateDenied.error));
    assert.equal((await (await db.from("talent_profiles").select("visibility").eq("id", owner.profile.id).single())).data.visibility, "public");

    for (const [payloadBody, expect] of [
      [{ subjectType: "request", subjectId: randomUUID(), action: "hide", reason: "Wrong subject kind" }, "invalid_submission"],
      [{ subjectType: "profile", subjectId: owner.profile.id, action: "delete", reason: "Wrong action" }, "invalid_submission"],
      [{ subjectType: "profile", subjectId: owner.profile.id, action: "hide", reason: "ab" }, "invalid_submission"],
      [{ subjectType: "profile", subjectId: "nope", action: "hide", reason: "Bad subject id" }, "invalid_submission"],
      [{ subjectType: "profile", subjectId: randomUUID(), action: "hide", reason: "Missing row" }, "not_found"],
    ]) {
      const outcome = await directRpc("marketplace_content_takedown", admin.id, payloadBody);
      assert.equal(outcome.error?.message.split(":")[0], expect, `${JSON.stringify(payloadBody)} -> ${outcome.error?.message}`);
    }
    const hostile = await directRpc("marketplace_content_takedown", admin.id,
      { subjectType: "profile", subjectId: "1::drop", action: "hide", reason: "Casting hostiles must not reach sql" });
    assert.equal(hostile.error?.message.split(":")[0], "invalid_submission");
    const extra = await directRpc("marketplace_content_takedown", admin.id,
      { subjectType: "profile", subjectId: owner.profile.id, action: "hide", reason: "Unexpected field", userId: owner.id });
    assert.equal(extra.error?.message.split(":")[0], "invalid_submission");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("redacted messages read back as moderator-removed text for everyone", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const fixture = await pairFixture({ stage: "active" });
    track.users.push(fixture.sender.id, fixture.recipient.id);
    track.briefs.push(fixture.brief.id);
    const moderator = await privacyMember({ role: "moderator" });
    track.users.push(moderator.id);
    const sent = await payload(await call("message.send", fixture.sender.token,
      { requestId: fixture.request.id, clientMessageId: randomUUID(), body: "Something abusive here" }));
    const message = sent.message;
    assert.equal(message.body, "Something abusive here");

    const redacted = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "message", subjectId: message.id, action: "redact", reason: "Harassment policy breach" });
    assert.equal(redacted.error, null, JSON.stringify(redacted.error));
    assert.equal(redacted.data.body.takedown.action, "redact");
    track.takedowns.push(redacted.data.body.takedown.id);
    const { data: row } = await db.from("messages").select("redacted_at,redacted_by,redaction_reason,body").eq("id", message.id).single();
    assert.ok(row.redacted_at);
    assert.equal(row.redacted_by, moderator.id);
    assert.equal(row.redaction_reason, "Harassment policy breach");
    assert.equal(row.body, "Something abusive here", "redaction masks the read, it does not destroy the row");

    for (const participant of [fixture.sender, fixture.recipient]) {
      const list = await payload(await get(`message.list&request_id=${fixture.request.id}`, participant.token));
      assert.equal(list.messages.length, 1);
      assert.equal(list.messages[0].id, message.id);
      assert.equal(list.messages[0].body, "[Removed by a moderator]");
    }
    // The raw column is still readable by the service role, so the mask is a presentation rule in the
    // mapper, and the same message via a direct update masks identically.
    const other = await payload(await call("message.send", fixture.recipient.token,
      { requestId: fixture.request.id, clientMessageId: randomUUID(), body: "Second message" }));
    const { error: directError } = await db.from("messages").update({ redacted_at: new Date().toISOString(), redaction_reason: "Safety review" }).eq("id", other.message.id);
    assert.equal(directError, null);
    const after = await payload(await get(`message.list&request_id=${fixture.request.id}`, fixture.sender.token));
    assert.deepEqual(after.messages.map((entry) => entry.body), ["[Removed by a moderator]", "[Removed by a moderator]"]);

    // A message redaction has no lift path through this RPC at all: the payload validator pairs
    // subjectType 'message' exclusively with action 'redact' (0010_privacy.sql:132), so the restore
    // branch is never reached for a message. That is the reachable invariant, and an account inside its
    // deletion grace window changes nothing about it.
    const plainRestore = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "message", subjectId: message.id, action: "restore", reason: "Appeal upheld" });
    assert.equal(plainRestore.error?.message.split(":")[0], "invalid_submission",
      "a message redaction cannot be restored through the takedown RPC");
    const staged = await linkedQueryAsync(`update public.marketplace_users set deletion_requested_at = now() where id = '${fixture.sender.id}';`);
    assert.equal(staged.status, 0);
    const graceRestore = await directRpc("marketplace_content_takedown", moderator.id,
      { subjectType: "message", subjectId: message.id, action: "restore", reason: "Appeal upheld while deletion is pending" });
    assert.equal(graceRestore.error?.message.split(":")[0], "invalid_submission",
      "a pending-deletion author's redaction stays redacted");
    const stillMasked = await payload(await get(`message.list&request_id=${fixture.request.id}`, fixture.recipient.token));
    assert.deepEqual(stillMasked.messages.map((entry) => entry.body), ["[Removed by a moderator]", "[Removed by a moderator]"],
      "both refused restores leave the mask in place");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("moderator message access is granted, bounded, and required for every non-participant read", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const fixture = await pairFixture({ stage: "disputed" });
    track.users.push(fixture.sender.id, fixture.recipient.id);
    track.briefs.push(fixture.brief.id);
    await call("message.send", fixture.sender.token,
      { requestId: fixture.request.id, clientMessageId: randomUUID(), body: "Disputed conversation" });
    const moderator = await privacyMember({ role: "moderator" });
    const admin = await privacyMember({ role: "admin" });
    const stranger = await privacyMember();
    track.users.push(moderator.id, admin.id, stranger.id);

    const reported = await payload(await call("report.create", fixture.sender.token,
      { subjectType: "request", subjectId: fixture.request.id, reason: "harassment", details: "Needs moderator review." }));
    const caseId = reported.report.id;
    track.cases.push(caseId);

    await expectError(await get(`message.list&request_id=${fixture.request.id}`, moderator.token), 403, "message_access_required",
      "a moderator without a grant cannot read the thread");
    await expectError(await get(`message.list&request_id=${fixture.request.id}`, stranger.token), 403, "message_access_required",
      "a member is never a moderator reader");

    const grant = await directRpc("marketplace_message_grant", admin.id,
      { caseId, moderatorId: moderator.id, scope: "message", expiresInMinutes: 60, reason: "Reviewing the dispute" });
    assert.equal(grant.error, null, JSON.stringify(grant.error));
    assert.equal(grant.data.status, 201);
    const grantId = grant.data.body.grant.id;
    track.grants.push(grantId);
    assert.equal(new Date(grant.data.body.grant.expires_at).getTime() > Date.now() + 59 * 60_000, true);
    assert.equal((await jobsMatching(`message_grant:${grantId}:`)).length, 2, "both parties are notified of the access");

    const read = await get(`message.list&request_id=${fixture.request.id}`, moderator.token);
    assert.equal(read.status, 200, await JSON.stringify(await read.clone().json()));
    assert.equal((await payload(read)).messages[0].body, "Disputed conversation");

    // Deliverable scope is a different key: it must not unlock messages.
    const deliverable = await directRpc("marketplace_message_grant", admin.id,
      { caseId, moderatorId: moderator.id, scope: "deliverable", expiresInMinutes: 60, reason: "Reviewing files" });
    assert.equal(deliverable.error, null, JSON.stringify(deliverable.error));
    track.grants.push(deliverable.data.body.grant.id);
    const unrelated = await pairFixture({ stage: "disputed" });
    track.users.push(unrelated.sender.id, unrelated.recipient.id);
    track.briefs.push(unrelated.brief.id);
    await expectError(await get(`message.list&request_id=${unrelated.request.id}`, moderator.token), 403, "message_access_required",
      "a grant for one request never opens another");

    // Revoking only the message grant leaves the deliverable grant, so the two scopes stay separate
    // keys: the thread closes and the delivery list stays open.
    const revoked = await directRpc("marketplace_message_grant_revoke", admin.id, { grantId, reason: "Review finished" });
    assert.equal(revoked.error, null, JSON.stringify(revoked.error));
    assert.ok(revoked.data.body.grant.revoked_at);
    assert.equal((await jobsMatching(`message_grant_revoke:${grantId}:`)).length, 2);
    await expectError(await get(`message.list&request_id=${fixture.request.id}`, moderator.token), 403, "message_access_required",
      "revocation cuts access immediately");
    const revokeAgain = await directRpc("marketplace_message_grant_revoke", admin.id, { grantId, reason: "Twice" });
    assert.equal(revokeAgain.error?.message.split(":")[0], "not_found", "a revoked grant cannot be revoked again");
    assert.equal((await get(`submission.list&request_id=${fixture.request.id}`, moderator.token)).status, 200,
      "the surviving deliverable grant still reads");

    // Settling the dispute closes every grant on it without touching the row: the predicate demands a
    // live disputed request, so an unrevoked unexpired grant stops reading the moment it resumes.
    const resumed = await call("request.transition", admin.token,
      { requestId: fixture.request.id, action: "resume", expectedVersion: fixture.request.version,
        reason: "Dispute resolved, collaboration resumes" });
    assert.equal(resumed.status, 200, await JSON.stringify(await resumed.clone().json()));
    assert.equal((await payload(resumed)).request.status, fixture.request.disputedFrom ?? "active");
    await expectError(await get(`submission.list&request_id=${fixture.request.id}`, moderator.token), 404, "request_not_found",
      "a settled dispute invalidates a grant that was never revoked");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("message grants demand an admin, a disputed request, a live case and a bounded window", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const disputed = await pairFixture({ stage: "disputed" });
    const active = await pairFixture({ stage: "active" });
    track.users.push(disputed.sender.id, disputed.recipient.id, active.sender.id, active.recipient.id);
    track.briefs.push(disputed.brief.id, active.brief.id);
    const moderator = await privacyMember({ role: "moderator" });
    const admin = await privacyMember({ role: "admin" });
    const member = await privacyMember();
    track.users.push(moderator.id, admin.id, member.id);
    const disputedCase = (await payload(await call("report.create", disputed.sender.token,
      { subjectType: "request", subjectId: disputed.request.id, reason: "harassment", details: "Dispute review." }))).report.id;
    const activeCase = (await payload(await call("report.create", active.sender.token,
      { subjectType: "request", subjectId: active.request.id, reason: "harassment", details: "Non-dispute review." }))).report.id;
    track.cases.push(disputedCase, activeCase);

    assert.equal((await directRpc("marketplace_message_grant", member.id,
      { caseId: disputedCase, moderatorId: moderator.id, scope: "message", expiresInMinutes: 60, reason: "Member attempt" }))
      .error?.message.split(":")[0], "forbidden");
    assert.equal((await directRpc("marketplace_message_grant", moderator.id,
      { caseId: disputedCase, moderatorId: moderator.id, scope: "message", expiresInMinutes: 60, reason: "Moderator attempt" }))
      .error?.message.split(":")[0], "forbidden", "only an administrator may grant access");

    for (const [body, expect] of [
      [{ caseId: activeCase, moderatorId: moderator.id, scope: "message", expiresInMinutes: 60, reason: "Not disputed" }, "invalid_transition"],
      [{ caseId: disputedCase, moderatorId: moderator.id, scope: "attachment", expiresInMinutes: 60, reason: "Bad scope" }, "invalid_submission"],
      [{ caseId: disputedCase, moderatorId: moderator.id, scope: "message", expiresInMinutes: 4, reason: "Too short" }, "invalid_submission"],
      [{ caseId: disputedCase, moderatorId: moderator.id, scope: "message", expiresInMinutes: 1441, reason: "Too long" }, "invalid_submission"],
      [{ caseId: disputedCase, moderatorId: moderator.id, scope: "message", expiresInMinutes: "60", reason: "Wrong json type" }, "invalid_submission"],
      [{ caseId: disputedCase, moderatorId: moderator.id, scope: "message", expiresInMinutes: 60, reason: "ab" }, "invalid_submission"],
      [{ caseId: disputedCase, moderatorId: member.id, scope: "message", expiresInMinutes: 60, reason: "Not a moderator" }, "forbidden"],
      [{ caseId: randomUUID(), moderatorId: moderator.id, scope: "message", expiresInMinutes: 60, reason: "No such case" }, "not_found"],
    ]) {
      const outcome = await directRpc("marketplace_message_grant", admin.id, body);
      assert.equal(outcome.error?.message.split(":")[0], expect, `${JSON.stringify(body)} -> ${outcome.error?.message}`);
    }
    const overCap = await directRpc("marketplace_message_grant", admin.id,
      { caseId: disputedCase, moderatorId: moderator.id, scope: "message", expiresInMinutes: 60 * 25, reason: "Beyond a day" });
    assert.equal(overCap.error?.message.split(":")[0], "invalid_submission");
    assert.equal((await db.from("moderator_message_access").select("id").eq("case_id", disputedCase)).data.length, 0,
      "no rejected attempt may leave a grant row");
  } finally {
    await purgePrivacy(track);
  }
});

hostedCase("finalization honours the grace window and then erases the account's personal text", async () => {
  const track = { users: [], cases: [], grants: [], exports: [], takedowns: [], profiles: [], briefs: [] };
  try {
    const member = await privacyMember();
    track.users.push(member.id);
    const profile = await createPublicProfile(member.id, { languages: ["English"], collaboration_modes: ["skill_exchange"] });
    track.profiles.push(profile.id);
    const brief = await publishedBrief(member.id);
    track.briefs.push(brief.id);
    assert.equal((await call("privacy.deletionRequest", member.token, { confirmation: member.email })).status, 202);
    const freshToken = await freshSession(member);
    const exportId = (await payload(await call("privacy.exportRequest", freshToken, {})))?.export?.id;
    assert.equal(exportId, undefined, "an account inside its grace window cannot start an export");

    const tooEarly = await directRpc("marketplace_account_deletion_finalize", member.id,
      { notBefore: new Date(Date.now() + 86_400_000).toISOString() });
    assert.equal(tooEarly.error?.message.split(":")[0], "deletion_grace");
    const backdated = await linkedQueryAsync(`update public.marketplace_users set deletion_requested_at = now() - interval '8 days' where id = '${member.id}';`);
    assert.equal(backdated.status, 0);
    const finalized = await directRpc("marketplace_account_deletion_finalize", member.id, {});
    assert.equal(finalized.error, null, JSON.stringify(finalized.error));
    assert.equal(finalized.data.body.authBanRequired, true);
    assert.ok(finalized.data.body.completedAt);

    const { data: row } = await db.from("marketplace_users").select("*").eq("id", member.id).single();
    assert.equal(new Date(row.deletion_completed_at).getTime(), new Date(finalized.data.body.completedAt).getTime());
    assert.equal(row.role, "member");
    assert.equal(row.verification_status, "rejected");
    assert.match(row.email, /^deleted-[0-9a-f-]+@invalid\.takeok$/);
    assert.equal(row.adult_attested_at, null);
    const { data: profileRow } = await db.from("talent_profiles").select("slug,headline,visibility,bio").eq("id", profile.id).single();
    // The replacement slug keys off the profile row's own id, not the account id, because the unique
    // constraint it has to satisfy is per profile (0010_privacy.sql:592).
    assert.equal(profileRow.slug, `deleted-${profile.id}`);
    assert.equal(profileRow.visibility, "private");
    assert.equal(profileRow.headline, "Former member");
    const { data: briefRow } = await db.from("briefs").select("title,status,visibility").eq("id", brief.id).single();
    assert.equal(briefRow.status, "closed");
    assert.equal(briefRow.visibility, "invite_only");
    assert.equal(briefRow.title, "Deleted brief");

    await expectError(await call("privacy.session", freshToken), 403, "account_unavailable", "a completed deletion closes the privacy shell");
    const replay = await directRpc("marketplace_account_deletion_finalize", member.id, {});
    assert.equal(replay.error, null, JSON.stringify(replay.error));
    assert.equal(new Date(replay.data.body.completedAt).getTime(), new Date(finalized.data.body.completedAt).getTime(),
      "the second call reports the first result");
    const settled = await jobsMatching(`account_finalize:${member.id}:`);
    assert.equal(settled.length, 1);
    assert.equal(settled[0].status, "done", "the queued finalization work is closed out, not rewritten");
  } finally {
    await purgePrivacy(track);
  }
});

test("the privacy deletion schema accepts only a well-formed single email", () => {
  assert.equal(privacyDeletionInputSchema.safeParse({ confirmation: "someone@example.com" }).success, true);
  assert.equal(privacyDeletionInputSchema.safeParse({ confirmation: "" }).success, false);
  assert.equal(privacyDeletionInputSchema.safeParse({ confirmation: "not-an-email" }).success, false);
  assert.equal(privacyDeletionInputSchema.safeParse({ confirmation: "a".repeat(321) }).success, false);
  assert.equal(privacyDeletionInputSchema.safeParse({ confirmation: "someone@example.com", extra: 1 }).success, false);
  assert.equal(privacyDeletionInputSchema.safeParse({}).success, false);
});

finalResidueSweep();
