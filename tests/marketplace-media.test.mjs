import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  anonymous, authenticatedDb, base, call, createProfile, db, directRpc, expectError, fetchWithGatewayRetry,
  finalResidueSweep, get, hostedCase, linkedQuery, linkedQueryAsync, onePixelPng, payload, portfolioInput,
  rpcArgs, serviceUpload, upload, user, verifyStorageResidue,
} from "./marketplace-test-helpers.mjs";

const identityWindow = process.env.MARKETPLACE_IDENTITY_EVIDENCE_ENABLED === "true";

async function addMedia(owner, profile, path, overrides = {}) {
  return call("portfolio.add", owner.token, portfolioInput(profile.id, {
    kind: "image", storagePath: path, externalUrl: null, title: "Headshot", ...overrides,
  }));
}

async function pendingVerification(actor) {
  await createProfile(actor.id);
  const created = await call("verification.create", actor.token, {});
  assert.equal(created.status, 201);
  return (await payload(created)).verification;
}

hostedCase("media.signUpload requires a bearer token", async () => {
  const response = await fetchWithGatewayRetry(`${base}?action=media.signUpload`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bucket: "portfolio-private", filename: "reel.mp4", mimeType: "video/mp4", sizeBytes: 1024 }),
  });
  await expectError(response, 401, "unauthorized");
});

hostedCase("upload enforces curated eligibility, exact shapes, MIME allowlists, and byte limits", async () => {
  const actor = await user();
  const uninvited = await user({ invited: false });
  const unattested = await user({ adult: false });
  // Task 21 retires the pilot invitation as an upload condition, so the member who is attested but never
  // invited must now get a ticket, and the one turned away is the member without an adult attestation.
  assert.equal(
    (await call("media.signUpload", uninvited.token, { bucket: "portfolio-private", filename: "a.png", mimeType: "image/png", sizeBytes: 10 })).status,
    200,
    "an invited-free attested member must still be able to start a portfolio upload",
  );
  await expectError(await call("media.signUpload", unattested.token, { bucket: "portfolio-private", filename: "a.png", mimeType: "image/png", sizeBytes: 10 }), 403, "attestation_required");
  const invalidUploads = [
    { bucket: "public", filename: "a.png", mimeType: "image/png", sizeBytes: 10 },
    { bucket: "deliverables-private", filename: "a.png", mimeType: "image/png", sizeBytes: 10 },
    { bucket: "portfolio-private", filename: "script.pdf", mimeType: "application/pdf", sizeBytes: 10 },
    { bucket: "portfolio-private", filename: "script.exe", mimeType: "application/x-msdownload", sizeBytes: 10 },
    { bucket: "verification-private", filename: "reel.mp4", mimeType: "video/mp4", sizeBytes: 10 },
    { bucket: "portfolio-private", filename: "a.png", mimeType: "image/png", sizeBytes: 104857601 },
    { bucket: "portfolio-private", filename: "a.png", mimeType: "image/png", sizeBytes: 10485761 },
    { bucket: "verification-private", filename: "a.png", mimeType: "image/png", sizeBytes: 5242881 },
    { bucket: "portfolio-private", filename: "a.png", mimeType: "image/png", sizeBytes: 1.5 },
    { bucket: "portfolio-private", filename: "a.png", mimeType: "image/png", sizeBytes: "10" },
    { bucket: "portfolio-private", filename: "a.png", mimeType: "image/png", sizeBytes: 10, extra: true },
  ];
  for (const [index, body] of invalidUploads.entries()) {
    const response = await call("media.signUpload", actor.token, body);
    const expected = !identityWindow && body.bucket === "verification-private" ? "policy_not_enabled" : body.sizeBytes === 10485761 || body.sizeBytes === 5242881 ? "file_too_large" : body.mimeType === "application/pdf" || body.mimeType === "application/x-msdownload" || body.mimeType === "video/mp4" ? "unsupported_media" : "validation_failed";
    await expectError(response, !identityWindow && body.bucket === "verification-private" ? 403 : 422, expected, `${index}: ${await response.clone().text()}`);
  }
});

hostedCase("portfolio download requires exact attached grant and current approved public relationship", async () => {
  const owner = await user();
  const viewer = await user();
  const pendingViewer = await user({ approved: false });
  const profile = await createProfile(owner.id);
  const path = await upload(owner, "portfolio-private");
  await expectError(await call("media.signDownload", viewer.token, { bucket: "portfolio-private", path }), 404, "media_not_found");
  const added = await addMedia(owner, profile, path);
  assert.equal(added.status, 201, await added.clone().text());
  const item = (await payload(added)).item;
  assert.equal(item.moderationReason, null);
  await expectError(await call("media.signDownload", viewer.token, { bucket: "portfolio-private", path }), 404, "media_not_found");
  assert.equal((await db.from("portfolio_items").update({ moderation_status: "approved" }).eq("id", item.id)).error, null);
  assert.equal((await db.from("talent_profiles").update({ visibility: "public" }).eq("id", profile.id)).error, null);
  await expectError(await call("media.signDownload", pendingViewer.token, { bucket: "portfolio-private", path }), 404, "media_not_found");
  const allowed = await call("media.signDownload", viewer.token, { bucket: "portfolio-private", path });
  const diagnostics = await linkedQuery(`select
    (select attached_at is not null from public.media_upload_grants where bucket = 'portfolio-private' and path = '${path}') as grant_attached,
    (select count(*) from public.portfolio_items where storage_path = '${path}') as item_count,
    (select count(*) from public.talent_profiles where id = '${profile.id}' and visibility = 'public') as public_profile,
    (select count(*) from public.marketplace_users where id = '${owner.id}' and verification_status = 'approved'
      and adult_attested_at is not null and suspended_at is null
      and deletion_requested_at is null and deletion_completed_at is null) as eligible_owner,
    (select count(*) from public.marketplace_users where id = '${viewer.id}' and verification_status = 'approved'
      and adult_attested_at is not null and suspended_at is null
      and deletion_requested_at is null and deletion_completed_at is null) as eligible_viewer,
    (select count(*) from storage.objects where bucket_id = 'portfolio-private' and name = '${path}'
      and metadata->>'mimetype' = 'image/png' and metadata->>'size' = '${onePixelPng.length}') as exact_object`);
  assert.deepEqual(diagnostics, [{ eligible_owner: 1, eligible_viewer: 1, exact_object: 1, grant_attached: true, item_count: 1, public_profile: 1 }]);
  assert.equal(allowed.status, 200, await allowed.clone().text());
  const body = await payload(allowed);
  assert.equal(body.mimeType, "image/png");
  assert.equal(body.mediaKind, "image");
  assert.equal(body.expiresIn, 300);
  assert.match(body.url, /token=/);
  const downloaded = await fetch(body.url);
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), onePixelPng);
  const { data: audits, error } = await db.from("audit_events").select("subject_id,metadata").eq("actor_id", viewer.id).eq("action", "media.download");
  assert.equal(error, null);
  assert.equal(audits.length, 1);
  assert.match(audits[0].subject_id, /^[0-9a-f]{64}$/);
  assert.deepEqual(audits[0].metadata, {});
  assert.equal((await db.from("media_upload_grants").update({ attached_at: null }).eq("bucket", "portfolio-private").eq("path", path)).error, null);
  await expectError(await call("media.signDownload", owner.token, { bucket: "portfolio-private", path }), 404, "media_not_found");
});

hostedCase("residue verification checks an object's real bucket and rejects it until removal", async () => {
  const owner = await user();
  const path = await serviceUpload(owner.id, "portfolio-private", `${owner.id}/residue.png`);
  const object = { bucket: "portfolio-private", path };
  await assert.rejects(verifyStorageResidue([object]), /No synthetic Storage objects may remain/);
  assert.equal((await db.storage.from("portfolio-private").remove([path])).error, null);
  await verifyStorageResidue([object]);
});

// Task 21 turns the pilot invitation into direct registration, which only works if a brand-new member can
// actually build the thing a reviewer later approves: their own work samples. So the entry test is not that
// the clause is gone from a predicate, it is that registration + attestation is enough to record work while
// every read of someone ELSE's listing keeps requiring an approved identity.
hostedCase("an attested unverified member records and reads their own work", async () => {
  const fresh = await user({ approved: false, invited: false });
  const other = await user();
  const mine = await createProfile(fresh.id);
  const theirs = await createProfile(other.id);

  const unattested = await user({ adult: false, invited: false });
  await expectError(await call("portfolio.add", unattested.token, portfolioInput(mine.id, { title: "Nothing" })), 403, "attestation_required");
  await expectError(await get(`portfolio.list&profile_id=${mine.id}`, unattested.token), 403, "attestation_required");

  const path = await upload(fresh, "portfolio-private");
  const added = await call("portfolio.add", fresh.token, portfolioInput(mine.id, {
    kind: "image", storagePath: path, externalUrl: null, title: "Still from a short",
  }));
  assert.equal(added.status, 201, await added.clone().text());
  const still = (await payload(added)).item;
  assert.equal(still.moderationStatus, "pending");
  assert.equal(still.moderationReason, null);
  const reel = (await payload(await call("portfolio.add", fresh.token, portfolioInput(mine.id, {
    externalUrl: "https://example.invalid/reel", title: "Reel",
  })))).item;

  const listed = await payload(await get(`portfolio.list&profile_id=${mine.id}`, fresh.token));
  assert.deepEqual(listed.items.map((item) => item.id).sort(), [still.id, reel.id].sort());
  assert.deepEqual(listed.items.map((item) => item.moderationStatus), ["pending", "pending"]);

  // Someone else's listing stays a verified read: relaxing attach must not relax discovery.
  await expectError(await get(`portfolio.list&profile_id=${theirs.id}`, fresh.token), 403, "verification_required");
  const theirItem = (await payload(await call("portfolio.add", other.token, portfolioInput(theirs.id, { title: "Theirs" })))).item;
  await expectError(await call("portfolio.remove", fresh.token, { itemId: theirItem.id }), 403, "forbidden");
});

hostedCase("an owner orders and removes their own work without leaving the file behind", async () => {
  const owner = await user({ approved: false, invited: false });
  const profile = await createProfile(owner.id);
  const path = await upload(owner, "portfolio-private");
  const still = (await payload(await call("portfolio.add", owner.token, portfolioInput(profile.id, {
    kind: "image", storagePath: path, externalUrl: null, title: "Still",
  })))).item;
  const reel = (await payload(await call("portfolio.add", owner.token, portfolioInput(profile.id, {
    externalUrl: "https://example.invalid/reel", title: "Reel", description: "Two minutes of screen work.",
  })))).item;

  await expectError(await call("portfolio.reorder", owner.token, { profileId: profile.id, itemIds: [reel.id] }), 422, "invalid_submission");
  const ordered = await call("portfolio.reorder", owner.token, { profileId: profile.id, itemIds: [reel.id, still.id] });
  assert.equal(ordered.status, 200, await ordered.clone().text());
  assert.deepEqual((await payload(ordered)).items.map((item) => item.id), [reel.id, still.id]);
  assert.deepEqual(
    (await payload(await get(`portfolio.list&profile_id=${profile.id}`, owner.token))).items.map((item) => item.id),
    [reel.id, still.id],
  );

  await expectError(await call("portfolio.remove", owner.token, { itemId: still.id, extra: true }), 422, "validation_failed");
  const removed = await call("portfolio.remove", owner.token, { itemId: still.id });
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(
    (await payload(await get(`portfolio.list&profile_id=${profile.id}`, owner.token))).items.map((item) => item.id),
    [reel.id],
  );
  // The uploaded bytes belong to the member: dropping the row has to schedule the file's deletion,
  // and the grant that authorised it must stop pointing at a work sample that no longer exists.
  const [residue] = linkedQuery(`select
    (select count(*)::int from public.portfolio_items where id = '${still.id}') as item_rows,
    (select count(*)::int from public.media_upload_grants where bucket = 'portfolio-private' and path = '${path}') as grant_rows,
    (select count(*)::int from public.jobs where type = 'storage_delete' and payload->>'path' = '${path}') as cleanup_jobs,
    (select count(*)::int from public.audit_events where action = 'portfolio.remove' and subject_id = '${still.id}') as audits`);
  assert.deepEqual(residue, { item_rows: 0, grant_rows: 0, cleanup_jobs: 1, audits: 1 });
  await expectError(await call("portfolio.remove", owner.token, { itemId: still.id }), 404, "portfolio_not_found");
});

hostedCase("a prefix alone cannot attach or download an unrelated object", async () => {
  const owner = await user();
  const other = await user();
  const profile = await createProfile(owner.id);
  const path = await serviceUpload(owner.id, "portfolio-private", `${owner.id}/unrelated.png`);
  await expectError(await addMedia(owner, profile, path), 403, "media_not_authorized");
  await expectError(await call("media.signDownload", other.token, { bucket: "portfolio-private", path: `${other.id}/missing.png` }), 404, "media_not_found");
  await expectError(await call("media.signDownload", other.token, { bucket: "public", path: "anything.png" }), 422, "validation_failed");
  for (const path of ["../secret.png", "/absolute.png", "folder//file.png", "folder\\file.png", " folder.png"]) {
    await expectError(await call("media.signDownload", other.token, { bucket: "portfolio-private", path }), 404, "media_not_found");
  }
});

hostedCase("attachment checks actual Storage MIME, bytes, kind, and immutable attached objects", async () => {
  const owner = await user();
  const profile = await createProfile(owner.id);
  const sizeTicket = await (await call("media.signUpload", owner.token, { bucket: "portfolio-private", filename: "size.png", mimeType: "image/png", sizeBytes: onePixelPng.length + 1 })).json();
  await fetch(sizeTicket.signedUrl, { method: "PUT", headers: { "Content-Type": "image/png" }, body: onePixelPng });
  await expectError(await addMedia(owner, profile, sizeTicket.path), 409, "media_missing");
  const mimeTicket = await (await call("media.signUpload", owner.token, { bucket: "portfolio-private", filename: "mime.png", mimeType: "image/png", sizeBytes: onePixelPng.length })).json();
  await fetch(mimeTicket.signedUrl, { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: onePixelPng });
  await expectError(await addMedia(owner, profile, mimeTicket.path), 409, "media_missing");
  const path = await upload(owner, "portfolio-private");
  await expectError(await addMedia(owner, profile, path, { kind: "video" }), 422, "invalid_submission");
  assert.equal((await addMedia(owner, profile, path)).status, 201);
  await expectError(await addMedia(owner, profile, path), 403, "media_not_authorized");
  const replace = await db.storage.from("portfolio-private").upload(path, onePixelPng, { contentType: "image/png", upsert: true });
  assert.ok(replace.error, "Attached media cannot be overwritten");
});

async function expectStorageRowLock(bucket, action, actor, body, expectedStatus) {
  const lockNamespace = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  const lockId = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  const path = body.storagePath ?? body.path;
  const label = `${action} waits for the exact ${bucket} Storage row lock`;
  const lockCompletion = linkedQueryAsync(`
    begin;
    select id from storage.objects
      where bucket_id = '${bucket}' and name = '${path}' for update;
    select pg_advisory_xact_lock(${lockNamespace}, ${lockId});
    do $wait_for_attachment$
    declare
      v_deadline timestamptz := clock_timestamp() + interval '12 seconds';
      v_waiting boolean;
    begin
      loop
        select exists (
          select 1 from pg_stat_activity blocked
          where blocked.wait_event_type = 'Lock'
            and blocked.wait_event = 'transactionid'
            and pg_backend_pid() = any(pg_blocking_pids(blocked.pid))
        ) into v_waiting;
        exit when v_waiting;
        if clock_timestamp() >= v_deadline then
          raise exception '${label}';
        end if;
        perform pg_sleep(0.1);
      end loop;
    end
    $wait_for_attachment$;
    commit;
  `);
  let response;
  try {
    const deadline = Date.now() + 30_000;
    let locked = false;
    while (Date.now() < deadline) {
      const [activity] = linkedQuery(`select exists (
        select 1 from pg_locks
        where locktype = 'advisory' and granted and objsubid = 2
          and classid = ${lockNamespace}::oid and objid = ${lockId}::oid
      ) as locked;`);
      if (activity.locked) { locked = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(locked, true, "The exact Storage row lock must be held before attachment starts");
    response = await call(action, actor.token, body);
  } finally {
    const outcome = await lockCompletion;
    assert.equal(outcome.status, 0, `Storage lock fixture failed: ${outcome.stderr || outcome.stdout}`);
  }
  assert.equal(response.status, expectedStatus, await response.clone().text());
}

hostedCase("portfolio attachment waits for the exact Storage row lock before committing", async () => {
  const owner = await user();
  const profile = await createProfile(owner.id);
  const path = await upload(owner, "portfolio-private");
  await expectStorageRowLock("portfolio-private", "portfolio.add", owner, portfolioInput(profile.id, {
    kind: "image", storagePath: path, externalUrl: null,
  }), 201);
  assert.equal((await db.from("portfolio_items").select("id").eq("storage_path", path)).error, null);
});

hostedCase("attached media rejects replacements that would change byte size with media_immutable", async () => {
  const owner = await user();
  const profile = await createProfile(owner.id);
  const path = await upload(owner, "portfolio-private");
  assert.equal((await addMedia(owner, profile, path)).status, 201);
  const replacementBytes = Buffer.concat([onePixelPng, Buffer.from("synthetic-replacement")]);
  assert.ok(replacementBytes.length > onePixelPng.length);
  const [immutability] = linkedQuery(`select pg_get_functiondef(
    'public.marketplace_reject_attached_media_update()'::regprocedure) as definition;`);
  assert.match(immutability.definition, /errcode = 'P0001', message = 'media_immutable:/);
  const replacement = await db.storage.from("portfolio-private").upload(path, replacementBytes, {
    contentType: "image/png", upsert: true,
  });
  assert.ok(replacement.error, "Attached media cannot be replaced with different bytes");
  // Storage redacts trigger text, so correlate its SQLSTATE with the verified trigger contract.
  assert.match(replacement.error.message, /database error, code: P0001/);
});

hostedCase("upload grants are service-only, RLS enabled, unreadable, and unforgeable with no client Storage policies", async () => {
  const owner = await user();
  await expectError(await call("media.signUpload", owner.token, { bucket: "portfolio-private", filename: "large.png", mimeType: "image/png", sizeBytes: 10485761 }), 422, "file_too_large");
  await expectError(await call("media.signUpload", owner.token, { bucket: "portfolio-private", filename: "script.pdf", mimeType: "application/pdf", sizeBytes: 1024 }), 422, "unsupported_media");
  const ticket = await (await call("media.signUpload", owner.token, { bucket: "portfolio-private", filename: "small.png", mimeType: "image/png", sizeBytes: onePixelPng.length })).json();
  for (const client of [anonymous, authenticatedDb(owner.token)]) {
    const direct = await client.from("media_upload_grants").select("*");
    assert.equal(direct.error?.code, "42501");
    assert.equal(direct.data, null);
    const forged = await client.from("media_upload_grants").insert({ bucket: "portfolio-private", path: `${owner.id}/forged.png`, user_id: owner.id, purpose: "portfolio", mime_type: "image/png", size_bytes: onePixelPng.length });
    assert.equal(forged.error?.code, "42501");
    for (const rpc of ["marketplace_portfolio_add", "marketplace_verification_attach", "marketplace_portfolio_moderate"]) {
      assert.equal((await client.rpc(rpc, rpcArgs(owner.id, rpc, {}))).error?.code, "42501");
    }
    assert.equal((await client.rpc("marketplace_storage_object_metadata", { p_bucket: "portfolio-private", p_path: `${owner.id}/small.png` })).error?.code, "42501");
  }
  const [schema] = linkedQuery(`
    select
      (select relrowsecurity from pg_class where oid = 'public.media_upload_grants'::regclass) as rls,
      (select count(*)::int from pg_policies where schemaname = 'storage' or tablename = 'media_upload_grants') as client_policies,
      (select count(*)::int from pg_class c cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl left join pg_roles r on r.oid = acl.grantee where c.oid = 'public.media_upload_grants'::regclass and (acl.grantee = 0 or r.rolname in ('anon','authenticated'))) as client_grants,
      (select count(*)::int from storage.buckets where id in ('portfolio-private','deliverables-private','verification-private') and not public) as private_buckets;
  `);
  assert.deepEqual(schema, { rls: true, client_policies: 0, client_grants: 0, private_buckets: 3 });
  assert.ok(ticket.path.startsWith(`${owner.id}/`));
});

hostedCase("portfolio links accept only trimmed absolute HTTP(S) URLs in HTTP and SQL", async () => {
  const owner = await user();
  const profile = await createProfile(owner.id);
  for (const externalUrl of ["javascript:alert(1)", "data:text/html,test", "ftp://example.invalid/work", "not a url", "https://"]) {
    await expectError(await call("portfolio.add", owner.token, portfolioInput(profile.id, { externalUrl })), 422, "validation_failed");
    const direct = await directRpc("marketplace_portfolio_add", owner.id, portfolioInput(profile.id, { externalUrl }));
    assert.match(direct.error?.message ?? "", /^invalid_submission:/);
  }
  for (const body of [
    portfolioInput(profile.id, { kind: "image" }),
    portfolioInput(profile.id, { storagePath: "x" }),
    portfolioInput(profile.id, { rightsDeclared: false }),
    portfolioInput(profile.id, { title: " " }),
    portfolioInput(profile.id, { unexpected: true }),
  ]) await expectError(await call("portfolio.add", owner.token, body), 422, "validation_failed");
  const added = await call("portfolio.add", owner.token, portfolioInput(profile.id, { externalUrl: "  https://example.invalid/work  " }));
  assert.equal(added.status, 201, await added.clone().text());
  assert.equal((await payload(added)).item.externalUrl, "https://example.invalid/work");
});

hostedCase("portfolio add is idempotent but rechecks current eligibility, ownership, and profile state", async () => {
  const owner = await user();
  const outsider = await user();
  const profile = await createProfile(owner.id);
  const body = portfolioInput(profile.id);
  const key = randomUUID();
  const first = await call("portfolio.add", owner.token, body, key);
  assert.equal(first.status, 201);
  assert.deepEqual(await payload(await call("portfolio.add", owner.token, body, key)), await payload(first));
  await expectError(await call("portfolio.add", owner.token, { ...body, title: "Changed" }, key), 409, "idempotency_conflict");
  assert.equal((await db.from("talent_profiles").update({ visibility: "suspended" }).eq("id", profile.id)).error, null);
  const suspended = await directRpc("marketplace_portfolio_add", owner.id, body, { key });
  assert.match(suspended.error?.message ?? "", /^forbidden:/);
  assert.equal((await db.from("talent_profiles").update({ visibility: "private" }).eq("id", profile.id)).error, null);
  // Task 21 moves the line for recording own work from "invited and approved" to "attested and active", so
  // the two demotions that used to block must now be harmless while the account-lifecycle ones still bite.
  for (const benign of [{ invited_at: null }, { verification_status: "pending" }]) {
    assert.equal((await db.from("marketplace_users").update(benign).eq("id", owner.id)).error, null);
    const replay = await directRpc("marketplace_portfolio_add", owner.id, body, { key });
    assert.equal(replay.error, null, `${Object.keys(benign)[0]} must not block recording own work: ${replay.error?.message ?? ""}`);
    assert.equal((await db.from("marketplace_users").update({
      invited_at: new Date().toISOString(), verification_status: "approved",
    }).eq("id", owner.id)).error, null);
  }
  for (const update of [
    { adult_attested_at: null },
    { suspended_at: new Date().toISOString() }, { deletion_requested_at: new Date().toISOString() },
    { deletion_completed_at: new Date().toISOString() },
  ]) {
    assert.equal((await db.from("marketplace_users").update(update).eq("id", owner.id)).error, null);
    const replay = await directRpc("marketplace_portfolio_add", owner.id, body, { key });
    assert.match(replay.error?.message ?? "", /^attestation_required:/);
    assert.equal((await db.from("marketplace_users").update({
      adult_attested_at: new Date().toISOString(),
      suspended_at: null, deletion_requested_at: null, deletion_completed_at: null,
    }).eq("id", owner.id)).error, null);
  }
  await expectError(await call("portfolio.add", outsider.token, body), 403, "forbidden");
});

hostedCase("direct portfolio RPC rejects malformed JSON before casts and rolls back", async () => {
  const owner = await user();
  const profile = await createProfile(owner.id);
  const valid = portfolioInput(profile.id);
  for (const body of [
    null, [], "bad", {}, { ...valid, profileId: "bad" }, { ...valid, profileId: 42 },
    { ...valid, kind: "audio" }, { ...valid, title: 42 }, { ...valid, description: null },
    { ...valid, storagePath: 42 }, { ...valid, externalUrl: 42 }, { ...valid, rightsDeclared: "true" },
    { ...valid, extra: true },
  ]) {
    const result = await directRpc("marketplace_portfolio_add", owner.id, body);
    assert.match(result.error?.message ?? "", /^invalid_submission:/, `Malformed direct payload must fail safely: ${JSON.stringify(body)}`);
  }
  const { data, error } = await db.from("portfolio_items").select("id").eq("profile_id", profile.id);
  assert.equal(error, null);
  assert.deepEqual(data, []);
  const { data: keys, error: keyError } = await db.from("idempotency_keys").select("id").eq("actor_id", owner.id);
  assert.equal(keyError, null);
  assert.deepEqual(keys, []);
});

hostedCase("verification attachment requires exact owned pending grant and byte-checked synthetic evidence", { skip: !identityWindow }, async () => {
  const owner = await user({ approved: false });
  const outsider = await user({ approved: false });
  const verification = await pendingVerification(owner);
  await pendingVerification(outsider);
  await expectError(await call("verification.attach", owner.token, { path: `${owner.id}/missing.png` }), 403, "media_not_authorized");
  const path = await upload(owner, "verification-private");
  await expectError(await call("verification.attach", outsider.token, { path }), 403, "media_not_authorized");
  const wrongSize = await (await call("media.signUpload", owner.token, { bucket: "verification-private", filename: "wrong-size.png", mimeType: "image/png", sizeBytes: onePixelPng.length + 1 })).json();
  assert.equal((await fetch(wrongSize.signedUrl, { method: "PUT", headers: { "Content-Type": "image/png" }, body: onePixelPng })).ok, true);
  await expectError(await call("verification.attach", owner.token, { path: wrongSize.path }), 409, "media_missing");
  const wrongMime = await (await call("media.signUpload", owner.token, { bucket: "verification-private", filename: "wrong-mime.png", mimeType: "image/png", sizeBytes: onePixelPng.length })).json();
  assert.equal((await fetch(wrongMime.signedUrl, { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: onePixelPng })).ok, true);
  await expectError(await call("verification.attach", owner.token, { path: wrongMime.path }), 409, "media_missing");
  const key = randomUUID();
  const first = await call("verification.attach", owner.token, { path }, key);
  assert.equal(first.status, 200);
  const firstBody = await payload(first);
  assert.equal(firstBody.verification.storagePath, path);
  const replay = await call("verification.attach", owner.token, { path }, key);
  assert.equal(replay.status, 200);
  assert.deepEqual(await payload(replay), firstBody);
  const downloaded = await call("media.signDownload", owner.token, { bucket: "verification-private", path });
  assert.equal(downloaded.status, 200);
  const signed = await payload(downloaded);
  assert.equal(signed.expiresIn, 300);
  const response = await fetch(signed.url);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), onePixelPng);
  assert.equal((await db.from("verification_cases").update({ status: "approved", reviewed_at: new Date().toISOString() }).eq("id", verification.id)).error, null);
  const locked = await directRpc("marketplace_verification_attach", owner.id, { path }, { key });
  assert.match(locked.error?.message ?? "", /^verification_locked:/);
  for (const body of [null, [], {}, { path: 42 }, { path: "x", extra: true }]) {
    const invalid = await directRpc("marketplace_verification_attach", owner.id, body);
    assert.match(invalid.error?.message ?? "", /^invalid_submission:/);
  }
});

hostedCase("verification attachment waits for the exact Storage row lock before committing", { skip: !identityWindow }, async () => {
  const owner = await user({ approved: false });
  await pendingVerification(owner);
  const path = await upload(owner, "verification-private");
  await expectStorageRowLock("verification-private", "verification.attach", owner, { path }, 200);
  const { data, error } = await db.from("verification_cases").select("storage_path").eq("user_id", owner.id).single();
  assert.equal(error, null);
  assert.equal(data.storage_path, path);
});

hostedCase("identity upload and attachment stay disabled outside the temporary development window", { skip: identityWindow }, async () => {
  const owner = await user({ approved: false });
  await pendingVerification(owner);
  await expectError(await call("media.signUpload", owner.token, { bucket: "verification-private", filename: "evidence.png", mimeType: "image/png", sizeBytes: onePixelPng.length }), 403, "policy_not_enabled");
  const path = await serviceUpload(owner.id, "verification-private", `${owner.id}/${randomUUID()}.png`);
  assert.equal((await db.from("media_upload_grants").insert({ bucket: "verification-private", path, user_id: owner.id, purpose: "verification", mime_type: "image/png", size_bytes: onePixelPng.length })).error, null);
  await expectError(await call("verification.attach", owner.token, { path }), 403, "policy_not_enabled");
});

hostedCase("identity downloads require owner or fully eligible moderator and exact attached case", { skip: !identityWindow }, async () => {
  const owner = await user({ approved: false });
  const moderator = await user({ role: "moderator" });
  const admin = await user({ role: "admin" });
  const pendingModerator = await user({ role: "moderator", approved: false });
  const invitedFreeModerator = await user({ role: "moderator", invited: false });
  const unattestedModerator = await user({ role: "moderator", adult: false });
  const suspendedModerator = await user({ role: "moderator" });
  const deletingModerator = await user({ role: "moderator" });
  const path = await upload(owner, "verification-private");
  await expectError(await call("media.signDownload", moderator.token, { bucket: "verification-private", path }), 404, "media_not_found");
  await pendingVerification(owner);
  assert.equal((await call("verification.attach", owner.token, { path })).status, 200);
  for (const update of [
    [invitedFreeModerator, { invited_at: null }], [unattestedModerator, { adult_attested_at: null }],
    [suspendedModerator, { suspended_at: new Date().toISOString() }], [deletingModerator, { deletion_requested_at: new Date().toISOString() }],
  ]) assert.equal((await db.from("marketplace_users").update(update[1]).eq("id", update[0].id)).error, null);
  const body = { bucket: "verification-private", path };
  assert.equal((await call("media.signDownload", owner.token, body)).status, 200);
  assert.equal((await call("media.signDownload", moderator.token, body)).status, 200);
  assert.equal((await call("media.signDownload", admin.token, body)).status, 200);
  await expectError(await call("media.signDownload", pendingModerator.token, body), 404, "media_not_found");
  // Task 21: an approved moderator who was never issued a pilot invitation is now fully eligible, and that is
  // the cheapest live proof that the invitation left the moderator path rather than only the docs.
  assert.equal((await call("media.signDownload", invitedFreeModerator.token, body)).status, 200);
  await expectError(await call("media.signDownload", unattestedModerator.token, body), 404, "media_not_found");
  await expectError(await call("media.signDownload", suspendedModerator.token, body), 403, "account_suspended");
  await expectError(await call("media.signDownload", deletingModerator.token, body), 403, "account_unavailable");
  assert.equal((await db.from("media_upload_grants").update({ attached_at: null }).eq("path", path)).error, null);
  await expectError(await call("media.signDownload", moderator.token, body), 404, "media_not_found");
});

hostedCase("moderation requires full moderator eligibility, persists only rejection reasons, and audits decisions", async () => {
  const owner = await user();
  const moderator = await user({ role: "moderator" });
  const member = await user();
  const profile = await createProfile(owner.id);
  const added = await addMedia(owner, profile, await upload(owner, "portfolio-private"));
  const itemId = (await payload(added)).item.id;
  await expectError(await call("portfolio.moderate", member.token, { itemId, decision: "approved" }), 403, "forbidden");
  await expectError(await call("portfolio.moderate", moderator.token, { itemId, decision: "rejected", reason: "" }), 422, "validation_failed");
  await expectError(await call("portfolio.moderate", moderator.token, { itemId, decision: "rejected", reason: "  No  " }), 422, "validation_failed");
  await expectError(await call("portfolio.moderate", moderator.token, { itemId, decision: "rejected", reason: "x".repeat(1001) }), 422, "validation_failed");
  const key = randomUUID();
  const rejected = await call("portfolio.moderate", moderator.token, { itemId, decision: "rejected", reason: "  Rights not demonstrated  " }, key);
  const rejectedBody = await payload(rejected);
  assert.equal(rejected.status, 200);
  assert.equal(rejectedBody.item.moderationReason, "Rights not demonstrated");
  await expectError(await call("portfolio.moderate", moderator.token, { itemId, decision: "rejected", reason: "  Rights not demonstrated  " }, key), 422, "invalid_submission");
  const { data: audit, error } = await db.from("audit_events").select("metadata").eq("actor_id", moderator.id).eq("action", "portfolio.rejected");
  assert.equal(error, null);
  assert.deepEqual(audit, [{ metadata: { decision: "rejected" } }]);
  assert.equal(JSON.stringify(audit).includes("Rights not demonstrated"), false);
  const { data: jobs, error: jobError } = await db.from("jobs").select("payload").eq("dedupe_key", `portfolio_moderated:${itemId}:rejected`);
  assert.equal(jobError, null);
  assert.equal(jobs.length, 1);
  assert.equal(JSON.stringify(jobs).includes("Rights not demonstrated"), false);
  const boundary = await addMedia(owner, profile, await upload(owner, "portfolio-private"));
  assert.equal(boundary.status, 201, await boundary.clone().text());
  const boundaryId = (await payload(boundary)).item.id;
  const bounded = await directRpc("marketplace_portfolio_moderate", moderator.id, {
    itemId: boundaryId, decision: "rejected", reason: `  ${"x".repeat(1000)}  `,
  });
  assert.equal(bounded.error, null, bounded.error?.message);
  const { data: boundedItem, error: boundedError } = await db.from("portfolio_items")
    .select("moderation_reason").eq("id", boundaryId).single();
  assert.equal(boundedError, null);
  assert.equal(boundedItem.moderation_reason.length, 1000);
  assert.equal((await db.from("portfolio_items").update({ moderation_status: "pending", moderation_reason: null }).eq("id", itemId)).error, null);
  const approved = await call("portfolio.moderate", moderator.token, { itemId, decision: "approved", reason: "Checked" });
  assert.equal(approved.status, 200);
  assert.equal((await payload(approved)).item.moderationReason, null);
  const stale = await directRpc("marketplace_portfolio_moderate", moderator.id, { itemId, decision: "approved", reason: "Checked" });
  assert.match(stale.error?.message ?? "", /^invalid_submission:/);
  for (const update of [
    { role: "member" }, { verification_status: "pending" },
    { adult_attested_at: null }, { suspended_at: new Date().toISOString() },
    { deletion_requested_at: new Date().toISOString() }, { deletion_completed_at: new Date().toISOString() },
  ]) {
    assert.equal((await db.from("marketplace_users").update(update).eq("id", moderator.id)).error, null);
    const replay = await directRpc("marketplace_portfolio_moderate", moderator.id, { itemId, decision: "approved", reason: "Checked" });
    assert.match(replay.error?.message ?? "", /^(forbidden|verification_required):/);
    assert.equal((await db.from("marketplace_users").update({
      role: "moderator", verification_status: "approved", adult_attested_at: new Date().toISOString(),
      suspended_at: null, deletion_requested_at: null, deletion_completed_at: null,
    }).eq("id", moderator.id)).error, null);
  }
  // Task 21: dropping the pilot invitation must not cost a moderator their desk. The item is already
  // decided here, so reaching the submission-shape check rather than an authorization code is the proof.
  assert.equal((await db.from("marketplace_users").update({ invited_at: null }).eq("id", moderator.id)).error, null);
  const invitedFree = await directRpc("marketplace_portfolio_moderate", moderator.id, { itemId, decision: "approved", reason: "Checked" });
  assert.match(invitedFree.error?.message ?? "", /^invalid_submission:/, "an invited-free moderator must still clear moderation authorization");
  for (const body of [null, [], {}, { itemId: "bad", decision: "approved", reason: "" }, { itemId, decision: "hidden", reason: "" }, { itemId, decision: "rejected", reason: 42 }, { itemId, decision: "approved", reason: "", extra: true }]) {
    const invalid = await directRpc("marketplace_portfolio_moderate", moderator.id, body);
    assert.match(invalid.error?.message ?? "", /^invalid_submission:/);
  }
});

function seedRateLimit(subject, action, currentCount, nextCount) {
  linkedQuery(`
    insert into public.rate_limits (subject, action, window_start, count)
    select '${subject}', '${action}',
      to_timestamp(floor(extract(epoch from clock_timestamp()) / 60) * 60) + window_offset,
      count
    from (values (interval '0 seconds', ${currentCount}), (interval '60 seconds', ${nextCount})) as windows(window_offset, count)
    where count > 0
    on conflict (subject, action, window_start) do update set count = excluded.count;
  `);
}

async function expectRateLimited(action, actor, body, limit) {
  // Prove the configured boundary once, then saturate both aligned windows so
  // a minute rollover between seeding and the assertion cannot reset the limit.
  seedRateLimit(`user:${actor.id}`, action, limit - 1, 0);
  const boundary = await call(action, actor.token, body);
  const expected = {
    "media.signUpload": 200, "media.signDownload": 200, "portfolio.add": 201,
    "verification.attach": 403, "portfolio.moderate": 404,
  }[action];
  if (expected < 300) assert.equal(boundary.status, expected, await boundary.clone().text());
  else await expectError(boundary, expected, action === "verification.attach" ? "media_not_authorized" : "portfolio_not_found");
  seedRateLimit(`user:${actor.id}`, action, limit, limit);
  await expectError(await call(action, actor.token, body), 429, "rate_limited");
}

hostedCase("media actions enforce exact per-actor rate limits", async () => {
  const uploader = await user();
  await expectRateLimited("media.signUpload", uploader, { bucket: "portfolio-private", filename: "rate.png", mimeType: "image/png", sizeBytes: onePixelPng.length }, 20);

  const downloader = await user();
  const downloadProfile = await createProfile(downloader.id);
  const publicPath = await upload(downloader, "portfolio-private");
  const publicItem = await addMedia(downloader, downloadProfile, publicPath);
  assert.equal((await db.from("portfolio_items").update({ moderation_status: "approved" }).eq("id", (await payload(publicItem)).item.id)).error, null);
  assert.equal((await db.from("talent_profiles").update({ visibility: "public" }).eq("id", downloadProfile.id)).error, null);
  await expectRateLimited("media.signDownload", downloader, { bucket: "portfolio-private", path: publicPath }, 30);

  const adder = await user();
  const adderProfile = await createProfile(adder.id);
  await expectRateLimited("portfolio.add", adder, portfolioInput(adderProfile.id), 20);

  const pending = await user({ approved: false });
  await pendingVerification(pending);
  if (identityWindow) {
    await expectRateLimited("verification.attach", pending, { path: `${pending.id}/missing.png` }, 10);
  } else {
    await expectError(await call("verification.attach", pending.token, { path: `${pending.id}/missing.png` }), 403, "policy_not_enabled");
  }
  const moderator = await user({ role: "moderator" });
  await expectRateLimited("portfolio.moderate", moderator, { itemId: randomUUID(), decision: "approved", reason: "" }, 30);
});

finalResidueSweep();
