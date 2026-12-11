import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.VITE_SUPABASE_URL ?? "http://127.0.0.1:54321";
const base = process.env.MARKETPLACE_FUNCTIONS_URL ?? "http://127.0.0.1:54321/functions/v1/marketplace";
const approvedHostedSupabaseUrl = "https://vqftiupivwnqurdztxzi.supabase.co";
const approvedHostedFunctionsUrl = `${approvedHostedSupabaseUrl}/functions/v1/marketplace`;
const supabaseHostname = new URL(supabaseUrl).hostname;
const functionsHostname = new URL(base).hostname;
const localHostnames = ["localhost", "127.0.0.1", "[::1]"];
const isLocalSupabase = localHostnames.includes(supabaseHostname);
const isLocalFunctions = localHostnames.includes(functionsHostname);

if (!isLocalSupabase && supabaseUrl !== approvedHostedSupabaseUrl) {
  throw new Error("Refusing database access: only the approved development URL is allowed");
}
if (!isLocalFunctions && base !== approvedHostedFunctionsUrl) {
  throw new Error("Refusing function access: only the approved development URL is allowed");
}
if (isLocalSupabase !== isLocalFunctions) {
  throw new Error("Refusing mixed local and hosted test targets");
}

const hostedTestsEnabled = supabaseUrl === approvedHostedSupabaseUrl &&
  base === approvedHostedFunctionsUrl && process.env.MARKETPLACE_HOSTED_DB_TESTS === "true";
const hostedTest = (name, run) => test(name, { skip: !hostedTestsEnabled }, run);

const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
const authOptions = { auth: { persistSession: false } };
const supabase = hostedTestsEnabled && process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY, authOptions)
  : null;
const anonymous = hostedTestsEnabled && anonKey
  ? createClient(supabaseUrl, anonKey, authOptions)
  : null;
const runId = randomUUID();
const emailPrefix = `task3-runtime-rls-${runId}-`;
const rateLimitSubject = `task3-runtime-rls-${runId}`;
const now = new Date().toISOString();
const marketplaceTables = [
  "marketplace_users",
  "roles",
  "skills",
  "talent_profiles",
  "profile_roles",
  "profile_skills",
  "briefs",
  "idempotency_keys",
  "rate_limits",
  "audit_events",
];

function assertOk(error, message) {
  assert.equal(error, null, message);
}

function strongPassword() {
  return `Task3!${randomBytes(24).toString("base64url")}`;
}

async function listSyntheticUsers(admin, prefix, cleanupErrors) {
  const syntheticUsers = [];
  const perPage = 1000;

  // auth-js truncates multi-digit Link-header page numbers; rely only on page length.
  for (let page = 1; ; page += 1) {
    const { data, error } = await admin.listUsers({ page, perPage });
    if (error) {
      cleanupErrors.push(`list synthetic users page ${page}: ${error.message}`);
      return [];
    }

    const { users } = data;
    syntheticUsers.push(...users.filter((user) => user.email?.startsWith(prefix)));
    if (users.length < perPage) return syntheticUsers;
  }
}

test("Auth cleanup scans all 12 full pages despite truncated pagination metadata", async () => {
  const prefix = `task3-runtime-rls-${randomUUID()}-`;
  const page12User = {
    id: randomUUID(),
    email: `${prefix}page-12@example.invalid`,
  };
  const requestedPages = [];
  const cleanupErrors = [];
  const admin = {
    async listUsers({ page, perPage }) {
      requestedPages.push(page);
      assert.equal(perPage, 1000);

      // Keep the metadata-driven implementation from looping forever on page 1.
      if (page === 1 && requestedPages.filter((value) => value === 1).length > 1) {
        return { data: { users: [] }, error: { message: "Auth pagination repeated page 1" } };
      }

      // An exact multiple of the page size requires one final empty-page request.
      if (page === 13) {
        return { data: { users: [], nextPage: null, lastPage: 12, total: 12000 }, error: null };
      }

      assert.ok(page >= 1 && page <= 12, `unexpected Auth page ${page}`);
      const users = Array.from({ length: 1000 }, (_, index) => ({
        id: `page-${page}-user-${index}`,
        email: `unrelated-${page}-${index}@example.invalid`,
      }));
      if (page === 12) users[0] = page12User;

      return {
        data: { users, nextPage: 1, lastPage: 1, total: 12000 },
        error: null,
      };
    },
  };

  const collectedUsers = await listSyntheticUsers(admin, prefix, cleanupErrors);

  assert.deepEqual(requestedPages, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  assert.deepEqual(collectedUsers, [page12User]);
  assert.deepEqual(cleanupErrors, []);
});

hostedTest("core marketplace tables and taxonomy exist", async () => {
  assert.ok(supabase, "hosted database coverage requires a service-role client");
  const { data: roles, error: rolesError } = await supabase.from("roles").select("id,label").order("id");
  assert.equal(rolesError, null);
  assert.ok(roles.some((row) => row.id === "actor"));
  assert.ok(roles.some((row) => row.id === "script-reader"));
  assert.ok(roles.some((row) => row.id === "voice-over-reader"));
  assert.ok(roles.some((row) => row.id === "filmmaker"));

  for (const table of ["marketplace_users", "talent_profiles", "briefs", "idempotency_keys"]) {
    const { error } = await supabase.from(table).select("*").limit(1);
    assert.equal(error, null, `${table} should exist`);
  }
});

hostedTest("hosted runtime enforces marketplace membership, gates, visibility, and table privileges", async () => {
  assert.ok(supabase && anonymous, "hosted runtime coverage requires service-role and anon clients");
  assert.ok(anonKey, "VITE_SUPABASE_ANON_KEY is required for hosted runtime coverage");
  const userIds = [];

  async function createSyntheticUser(label) {
    const email = `${emailPrefix}${label}@example.invalid`;
    const password = strongPassword();
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    assertOk(error, `create synthetic ${label} user`);
    const user = data.user;
    userIds.push(user.id);

    const { data: memberships, error: membershipError } = await supabase
      .from("marketplace_users")
      .select("id,email,verification_status,invited_at,adult_attested_at,suspended_at,deletion_requested_at")
      .eq("id", user.id);
    assertOk(membershipError, `read trigger-created ${label} membership`);
    assert.equal(memberships.length, 1, `trigger should create the ${label} membership`);
    assert.equal(memberships[0].email, email);
    assert.equal(memberships[0].verification_status, "pending");
    assert.equal(memberships[0].invited_at, null);
    assert.equal(memberships[0].adult_attested_at, null);
    assert.equal(memberships[0].suspended_at, null);
    assert.equal(memberships[0].deletion_requested_at, null);

    const client = createClient(supabaseUrl, anonKey, authOptions);
    const { error: signInError } = await client.auth.signInWithPassword({
      email,
      password,
    });
    assertOk(signInError, `sign in synthetic ${label} user`);
    return { ...user, client };
  }

  async function attestAndApprove(user, verified = true) {
    const { data: attestation, error: attestationError } = await supabase.rpc(
      "marketplace_account_attest_adult",
      {
        p_actor: user.id,
        p_route: "tests/task3-runtime-rls",
        p_key: randomUUID(),
        p_request_hash: randomUUID(),
        p_payload: { accepted: true, policyVersion: "2026-11-26" },
        p_correlation_id: randomUUID(),
      },
    );
    assertOk(attestationError, `attest ${user.email}`);
    assert.equal(attestation.body.ok, true);
    assert.ok(attestation.body.adultAttestedAt);

    if (verified) {
      const { error } = await supabase
        .from("marketplace_users")
        .update({ verification_status: "approved", updated_at: now })
        .eq("id", user.id);
      assertOk(error, `approve ${user.email}`);
    }
  }

  function profilePayload(user) {
    return {
      user_id: user.id,
      slug: `task3-${runId}-${user.id.slice(0, 8)}`,
      headline: "Synthetic runtime profile",
      bio: "Controlled test data for marketplace row-level policy verification.",
      city: "Test City",
      languages: ["en"],
      collaboration_modes: ["skill_exchange"],
      availability: "Available for deterministic test scenarios.",
      availability_status: "available",
      visibility: "public",
    };
  }

  async function createProfile(user, visibility = "public") {
    const { data, error } = await supabase
      .from("talent_profiles")
      .insert({ ...profilePayload(user), visibility })
      .select("id")
      .single();
    assertOk(error, `create ${visibility} synthetic profile`);
    return data.id;
  }

  function briefPayload(ownerId, title, visibility, status) {
    return {
      owner_id: ownerId,
      title,
      description: "Controlled test brief for marketplace visibility verification.",
      role_ids: ["actor"],
      skill_ids: ["actor-screen"],
      deliverables: "A synthetic test deliverable.",
      acceptance_criteria: "The deterministic test assertions pass.",
      deadline: "2027-12-31",
      city: "Test City",
      remote: true,
      languages: ["en"],
      collaboration_mode: "skill_exchange",
      usage_rights: "Testing only.",
      attribution: "Synthetic runtime test.",
      revision_limit: 1,
      cancellation_terms: "Testing only.",
      visibility,
      status,
    };
  }

  async function createBrief(ownerId, title, visibility, status) {
    const { data, error } = await supabase
      .from("briefs")
      .insert(briefPayload(ownerId, title, visibility, status))
      .select("id")
      .single();
    assertOk(error, `create ${visibility}/${status} synthetic brief`);
    return data.id;
  }

  async function assertRowVisible(client, table, value, visible, column = "id") {
    const { data, error } = await client.from(table).select(column).eq(column, value);
    assertOk(error, `read ${table} as synthetic viewer`);
    assert.deepEqual(
      data.map((row) => row[column]),
      visible ? [value] : [],
      `${table} row ${value} visibility should be ${visible}`,
    );
  }

  async function assertViewerDiscovery(visible, publicProfileId, publicBriefId) {
    for (const [table, count] of [["roles", 9], ["skills", 19]]) {
      const { data, error } = await viewer.client.from(table).select("id").eq("active", true);
      assertOk(error, `read ${table} as synthetic viewer`);
      assert.equal(data.length, visible ? count : 0, `${table} access should be ${visible}`);
    }
    await assertRowVisible(viewer.client, "talent_profiles", publicProfileId, visible);
    await assertRowVisible(viewer.client, "briefs", publicBriefId, visible);
  }

  let viewer;

  try {
    viewer = await createSyntheticUser("viewer");
    const owner = await createSyntheticUser("owner");
    const peer = await createSyntheticUser("peer");
    const unverified = await createSyntheticUser("unverified");

    const { data: initialTaxonomy, error: initialTaxonomyError } = await viewer.client
      .from("roles")
      .select("id");
    assertOk(initialTaxonomyError, "read taxonomy before attestation");
    assert.deepEqual(initialTaxonomy, [], "an unattested user cannot read taxonomy");

    await attestAndApprove(viewer);
    await attestAndApprove(owner);
    await attestAndApprove(peer);
    await attestAndApprove(unverified, false);

    // Task 21: none of these four accounts was ever issued a pilot invitation, and the row-level security
    // policies must therefore open the taxonomy on attestation alone rather than on a curation flag.
    const { data: attestedTaxonomy, error: attestedTaxonomyError } = await viewer.client
      .from("roles")
      .select("id");
    assertOk(attestedTaxonomyError, "read taxonomy after attestation without an invitation");
    assert.ok((attestedTaxonomy ?? []).length > 0, "an invited-free attested user can read the active taxonomy");

    const { data: ownMembership, error: ownMembershipError } = await viewer.client
      .from("marketplace_users")
      .select("id,email,verification_status,adult_attested_at,invited_at")
      .eq("id", viewer.id)
      .single();
    assertOk(ownMembershipError, "read own marketplace membership");
    assert.equal(ownMembership.id, viewer.id);
    assert.equal(ownMembership.email, viewer.email);
    assert.equal(ownMembership.verification_status, "approved");
    assert.ok(ownMembership.adult_attested_at);
    assert.equal(ownMembership.invited_at, null, "direct registration leaves the pilot invitation unset");
    await assertRowVisible(viewer.client, "marketplace_users", owner.id, false);

    const publicProfileId = await createProfile(owner);
    const privateProfileId = await createProfile(peer, "private");
    const unverifiedProfileId = await createProfile(unverified);
    const publicBriefId = await createBrief(owner.id, "Synthetic public brief", "verified", "published");
    const inviteOnlyBriefId = await createBrief(owner.id, "Synthetic invite-only brief", "invite_only", "published");
    const draftBriefId = await createBrief(owner.id, "Synthetic draft brief", "verified", "draft");
    const unverifiedBriefId = await createBrief(unverified.id, "Synthetic unverified brief", "verified", "published");

    for (const profileId of [publicProfileId, privateProfileId, unverifiedProfileId]) {
      const { error: profileRoleError } = await supabase
        .from("profile_roles")
        .insert({ profile_id: profileId, role_id: "actor" });
      assertOk(profileRoleError, `create synthetic role association for profile ${profileId}`);
      const { error: profileSkillError } = await supabase
        .from("profile_skills")
        .insert({ profile_id: profileId, skill_id: "actor-screen" });
      assertOk(profileSkillError, `create synthetic skill association for profile ${profileId}`);
    }

    await assertViewerDiscovery(true, publicProfileId, publicBriefId);
    for (const [table, visibleProfileId, hiddenProfileId] of [
      ["profile_roles", publicProfileId, privateProfileId],
      ["profile_skills", publicProfileId, privateProfileId],
    ]) {
      await assertRowVisible(viewer.client, table, visibleProfileId, true, "profile_id");
      await assertRowVisible(viewer.client, table, hiddenProfileId, false, "profile_id");
      await assertRowVisible(viewer.client, table, unverifiedProfileId, false, "profile_id");
    }
    await assertRowVisible(viewer.client, "talent_profiles", privateProfileId, false);
    await assertRowVisible(viewer.client, "briefs", inviteOnlyBriefId, false);
    await assertRowVisible(viewer.client, "briefs", draftBriefId, false);
    await assertRowVisible(viewer.client, "talent_profiles", unverifiedProfileId, false);
    await assertRowVisible(viewer.client, "briefs", unverifiedBriefId, false);

    for (const gate of ["suspended_at", "deletion_requested_at"]) {
      const { error } = await supabase
        .from("marketplace_users")
        .update({ [gate]: now, updated_at: now })
        .eq("id", viewer.id);
      assertOk(error, `set ${gate}`);
      await assertViewerDiscovery(false, publicProfileId, publicBriefId);

      const { error: clearError } = await supabase
        .from("marketplace_users")
        .update({ [gate]: null, updated_at: now })
        .eq("id", viewer.id);
      assertOk(clearError, `clear ${gate}`);
      await assertViewerDiscovery(true, publicProfileId, publicBriefId);
    }

    const helperChecks = [
      ["marketplace_current_user_can_enter", {}, true],
      ["marketplace_current_user_verified", {}, true],
      ["marketplace_public_profile_visible", { p_profile: publicProfileId }, true],
      ["marketplace_public_profile_visible", { p_profile: privateProfileId }, false],
      ["marketplace_brief_visible", { p_brief: publicBriefId }, true],
      ["marketplace_brief_visible", { p_brief: inviteOnlyBriefId }, false],
    ];
    for (const [name, args, expected] of helperChecks) {
      const { data, error } = await viewer.client.rpc(name, args);
      assertOk(error, `call intentional authenticated helper ${name}`);
      assert.equal(data, expected, `${name} should return ${expected}`);
    }

    for (const table of marketplaceTables) {
      const { error } = await anonymous.from(table).select("*").limit(1);
      assert.equal(error?.code, "42501", `anonymous users cannot read ${table}`);
    }

    const writeCases = [
      {
        table: "marketplace_users",
        insert: { id: viewer.id, email: viewer.email },
        update: { locale: "en-IN" },
        target: ["id", viewer.id],
      },
      {
        table: "roles",
        insert: { id: "actor", label: "Actor", description: "Screen and stage performers" },
        update: { label: "Actor" },
        target: ["id", "actor"],
      },
      {
        table: "skills",
        insert: { id: "actor-screen", role_id: "actor", label: "Screen acting" },
        update: { label: "Screen acting" },
        target: ["id", "actor-screen"],
      },
      {
        table: "talent_profiles",
        insert: profilePayload(viewer),
        update: { headline: "Synthetic runtime profile" },
        target: ["id", publicProfileId],
      },
      {
        table: "profile_roles",
        insert: { profile_id: publicProfileId, role_id: "actor" },
        update: { role_id: "actor" },
        target: ["profile_id", publicProfileId],
      },
      {
        table: "profile_skills",
        insert: { profile_id: publicProfileId, skill_id: "actor-screen" },
        update: { skill_id: "actor-screen" },
        target: ["profile_id", publicProfileId],
      },
      {
        table: "briefs",
        insert: briefPayload(viewer.id, "Synthetic unauthorized brief", "verified", "published"),
        update: { title: "Synthetic public brief" },
        target: ["id", publicBriefId],
      },
      {
        table: "idempotency_keys",
        insert: {
          actor_id: viewer.id,
          route: "tests/task3-runtime-rls",
          key: randomUUID(),
          request_hash: randomUUID(),
          response_status: 0,
          response_json: null,
        },
        update: { route: "tests/task3-runtime-rls" },
        target: ["actor_id", viewer.id],
      },
      {
        table: "rate_limits",
        insert: { subject: rateLimitSubject, action: "test", window_start: now, count: 1 },
        update: { count: 1 },
        target: ["subject", rateLimitSubject],
      },
      {
        table: "audit_events",
        insert: {
          actor_id: viewer.id,
          action: "test",
          subject_type: "marketplace_user",
          subject_id: viewer.id,
          metadata: {},
          correlation_id: randomUUID(),
        },
        update: { action: "account.attest_adult" },
        target: ["subject_id", viewer.id],
      },
    ];

    for (const { table, insert, update, target } of writeCases) {
      const insertResult = await viewer.client.from(table).insert(insert);
      assert.equal(insertResult.error?.code, "42501", `authenticated users cannot insert into ${table}`);
      const updateResult = await viewer.client.from(table).update(update).eq(target[0], target[1]);
      assert.equal(updateResult.error?.code, "42501", `authenticated users cannot update ${table}`);
      const deleteResult = await viewer.client.from(table).delete().eq(target[0], target[1]);
      assert.equal(deleteResult.error?.code, "42501", `authenticated users cannot delete from ${table}`);
    }
  } finally {
    const cleanupErrors = [];
    const cleanupIds = new Set(userIds);

    for (const user of await listSyntheticUsers(supabase.auth.admin, emailPrefix, cleanupErrors)) {
      cleanupIds.add(user.id);
    }

    for (const id of cleanupIds) {
      const { error: auditError } = await supabase
        .from("audit_events")
        .delete()
        .eq("subject_type", "marketplace_user")
        .eq("subject_id", id);
      if (auditError) cleanupErrors.push(`delete synthetic audit events: ${auditError.message}`);

      const { error: deleteError } = await supabase.auth.admin.deleteUser(id);
      if (deleteError) cleanupErrors.push(`delete synthetic Auth user: ${deleteError.message}`);
    }

    const { error: rateLimitError } = await supabase
      .from("rate_limits")
      .delete()
      .like("subject", `${rateLimitSubject}%`);
    if (rateLimitError) cleanupErrors.push(`delete synthetic rate limits: ${rateLimitError.message}`);

    const remainingUsers = await listSyntheticUsers(supabase.auth.admin, emailPrefix, cleanupErrors);
    if (cleanupIds.size > 0) {
      const ids = [...cleanupIds];
      for (const [table, column] of [
        ["marketplace_users", "id"],
        ["talent_profiles", "user_id"],
        ["briefs", "owner_id"],
      ]) {
        const { data, error } = await supabase.from(table).select("id").in(column, ids);
        if (error) cleanupErrors.push(`verify ${table} cascade: ${error.message}`);
        else if (data.length > 0) cleanupErrors.push(`${table} cascade left ${data.length} rows`);
      }
      const { data: auditEvents, error: auditEventsError } = await supabase
        .from("audit_events")
        .select("id")
        .eq("subject_type", "marketplace_user")
        .in("subject_id", ids.map(String));
      if (auditEventsError) cleanupErrors.push(`verify audit cleanup: ${auditEventsError.message}`);
      else if (auditEvents.length > 0) cleanupErrors.push(`audit cleanup left ${auditEvents.length} rows`);
    }

    assert.deepEqual(cleanupErrors, [], "all synthetic runtime resources must be cleaned up");
    assert.deepEqual(remainingUsers, [], "no synthetic Auth users may remain after the test");
  }
});
