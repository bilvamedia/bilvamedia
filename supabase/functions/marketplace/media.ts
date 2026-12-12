import { createHash } from "node:crypto";
import { z } from "npm:zod@3.25.76";
import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { toPortfolioItem, toVerificationCase } from "../../../marketplace/domain/mappers.ts";
import { getActor, requireCurated, requireModerator, requireVerified } from "./_shared/auth.ts";
import { audit } from "./_shared/audit.ts";
import { serviceDb } from "./_shared/db.ts";
import { json, readJson } from "./_shared/http.ts";
import { canReadModeratorScope } from "./_shared/moderation-access.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";

const baseUploadFields = {
  filename: z.string().min(1).max(180),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().positive().max(104857600),
};
// bucket-discriminated: requestId is accepted only for deliverables uploads.
const uploadSchema = z.discriminatedUnion("bucket", [
  z.object({ bucket: z.enum(["portfolio-private", "verification-private"]), ...baseUploadFields }).strict(),
  z.object({ bucket: z.literal("deliverables-private"), requestId: z.string().uuid(), ...baseUploadFields }).strict(),
]);

const limits: Record<string, Record<string, number>> = {
  "portfolio-private": { "image/jpeg": 10485760, "image/png": 10485760, "image/webp": 10485760, "video/mp4": 104857600, "video/webm": 104857600 },
  "verification-private": { "image/jpeg": 5242880, "image/png": 5242880, "image/webp": 5242880, "application/pdf": 5242880 },
  "deliverables-private": { "image/jpeg": 10485760, "image/png": 10485760, "image/webp": 10485760, "video/mp4": 104857600, "video/webm": 104857600, "application/pdf": 52428800 },
};
const purposes: Record<string, string> = {
  "portfolio-private": "portfolio", "verification-private": "verification", "deliverables-private": "deliverable",
};
const extensions: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4", "video/webm": "webm", "application/pdf": "pdf" };
const bucketSchema = z.enum(["portfolio-private", "deliverables-private", "verification-private"]);
const pathSchema = z.string().min(1).max(300);
const safePathSchema = pathSchema.refine((value) => value === value.trim()
  && !value.includes("\\") && value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."), "Invalid Storage path");
const httpUrlSchema = z.string().trim().min(1).max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname) && value === value.trim();
  } catch { return false; }
}, "Enter an absolute HTTP or HTTPS URL");

// Also read by verification.status so the page can withhold an upload control the refusal below
// would always reject; the flag stays the single source of truth.
export function identityEnabled(): boolean {
  return Deno.env.get("MARKETPLACE_IDENTITY_EVIDENCE_ENABLED") === "true";
}

const DENY_UPLOAD = "Only the provider of an active or submitted collaboration can upload deliverables";

// Mirrors the RPC-side cancellation gate in marketplace_submission_create instead
// of relying on it: a grant minted before a cancellation request would otherwise
// stay usable, and the storage policy has no view of the agreement state.
async function assertDeliverableUpload(actorId: string, requestId: string): Promise<void> {
  const database = serviceDb();
  const { data, error } = await database.from("requests")
    .select("recipient_user_id,brief_id,status,cancellation_requested_by").eq("id", requestId).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be loaded");
  if (!data) throw new MarketplaceError(404, "request_not_found", "The request was not found");
  if (data.recipient_user_id !== actorId || (data.status !== "active" && data.status !== "submitted")
    || data.cancellation_requested_by) {
    throw new MarketplaceError(403, "forbidden", DENY_UPLOAD);
  }
  const { data: brief, error: briefError } = await database.from("briefs").select("collaboration_mode")
    .eq("id", data.brief_id).maybeSingle();
  if (briefError) throw new MarketplaceError(500, "database_error", "The brief could not be loaded");
  if (!brief) throw new MarketplaceError(404, "request_not_found", "The brief is no longer available");
  if (brief.collaboration_mode === "skill_exchange") {
    throw new MarketplaceError(403, "forbidden", "Skill exchange collaborations record feedback without deliverable files");
  }
  const { data: agreement, error: agreementError } = await database.from("agreements").select("terms")
    .eq("request_id", requestId).eq("status", "signed").order("version", { ascending: false }).limit(1).maybeSingle();
  if (agreementError) throw new MarketplaceError(500, "database_error", "The agreement could not be loaded");
  if (!agreement) throw new MarketplaceError(403, "forbidden", DENY_UPLOAD);
  if (data.status !== "submitted") return;
  const { data: latest, error: submissionError } = await database.from("submissions").select("version")
    .eq("request_id", requestId).is("replaced_at", null).order("version", { ascending: false }).limit(1).maybeSingle();
  if (submissionError) throw new MarketplaceError(500, "database_error", "The submission could not be loaded");
  const revisionLimit = Number(agreement.terms?.revisionLimit ?? -1);
  if (latest && Number(latest.version) > revisionLimit) {
    throw new MarketplaceError(422, "revision_limit", "This submission has reached the agreed revision limit");
  }
}

export async function signUpload(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const input = await readJson(request, uploadSchema);
  if (input.bucket === "verification-private" && !identityEnabled()) {
    throw new MarketplaceError(403, "policy_not_enabled", "Identity evidence upload is disabled until the approved privacy and retention policy is enabled");
  }
  const purpose = purposes[input.bucket];
  if (input.bucket === "deliverables-private") {
    requireVerified(actor);
    await assertDeliverableUpload(actor.id, input.requestId);
  }
  const limit = limits[input.bucket]?.[input.mimeType];
  if (!limit) throw new MarketplaceError(422, "unsupported_media", "This file type is not allowed");
  if (input.sizeBytes > limit) throw new MarketplaceError(422, "file_too_large", `This file exceeds the ${limit} byte limit`);
  await enforceRateLimit(request, actor.id, "media.signUpload", 20);
  const path = `${actor.id}/${crypto.randomUUID()}.${extensions[input.mimeType]}`;
  const db = serviceDb();
  const grant = await db.from("media_upload_grants").insert({
    bucket: input.bucket, path, user_id: actor.id,
    purpose, mime_type: input.mimeType, size_bytes: input.sizeBytes,
    request_id: input.bucket === "deliverables-private" ? input.requestId : null,
  }).select("path").single();
  if (grant.error) throw grant.error;
  const { data, error } = await db.storage.from(input.bucket).createSignedUploadUrl(path);
  if (error || !data?.signedUrl) {
    const { error: cleanupError } = await db.from("media_upload_grants").delete()
      .eq("bucket", input.bucket).eq("path", path).eq("user_id", actor.id)
      .eq("purpose", purpose).is("attached_at", null);
    if (cleanupError) {
      throw new MarketplaceError(503, "storage_unavailable", "Media upload is temporarily unavailable");
    }
    throw new MarketplaceError(503, "storage_unavailable", "Media upload is temporarily unavailable");
  }
  return json({ ok: true, path, token: data.token, signedUrl: data.signedUrl }, 200, request);
}

type PrivateBucket = "portfolio-private" | "deliverables-private" | "verification-private";

async function viewerEligibility(db: ReturnType<typeof serviceDb>, actorId: string): Promise<{ curated: boolean; verified: boolean; moderator: boolean }> {
  const { data, error } = await db.from("marketplace_users")
    .select("role,verification_status,adult_attested_at,suspended_at,deletion_requested_at,deletion_completed_at")
    .eq("id", actorId).maybeSingle();
  const curated = !error && Boolean(data && data.adult_attested_at
    && !data.suspended_at && !data.deletion_requested_at && !data.deletion_completed_at);
  return {
    curated,
    verified: curated && data?.verification_status === "approved",
    moderator: curated && data?.verification_status === "approved" && (data.role === "moderator" || data.role === "admin"),
  };
}

type Viewer = Awaited<ReturnType<typeof viewerEligibility>>;

function activeVerified(row: Record<string, unknown> | null | undefined): boolean {
  return Boolean(row && row.verification_status === "approved" && row.adult_attested_at
    && !row.suspended_at && !row.deletion_requested_at && !row.deletion_completed_at);
}

/** The caller's eligibility is resolved once by the caller of this function, because a batch asks the same
    question for every path it signs. The decision itself stays here so a preview and a download can never
    drift apart. */
async function authorizeDownload(db: ReturnType<typeof serviceDb>, viewer: Viewer, actorId: string, bucket: PrivateBucket, path: string): Promise<void> {
  const { data: grant, error } = await db.from("media_upload_grants").select("user_id,purpose,request_id,attached_at,mime_type,size_bytes")
    .eq("bucket", bucket).eq("path", path).maybeSingle();
  if (error || !grant?.attached_at || grant.purpose !== purposes[bucket]) {
    throw new MarketplaceError(404, "media_not_found", "Media not found");
  }
  if (bucket === "deliverables-private") {
    // The file must be attached to a submission of a request the viewer belongs to; a moderator
    // reaches the same file only through a live deliverable-scope grant on a disputed request.
    if (!viewer.verified || !grant.request_id) throw new MarketplaceError(404, "media_not_found", "Media not found");
    const { data: linkedRow } = await db.from("submission_files").select("id, submissions!inner(request_id)")
      .eq("storage_path", path).maybeSingle();
    const linked = linkedRow as unknown as { submissions?: { request_id?: unknown } } | null;
    if (!linked?.submissions || String(linked.submissions.request_id) !== String(grant.request_id)) {
      throw new MarketplaceError(404, "media_not_found", "Media not found");
    }
    const { data: request } = await db.from("requests").select("id,sender_id,recipient_user_id")
      .eq("id", grant.request_id).maybeSingle();
    if (!request) throw new MarketplaceError(404, "media_not_found", "Media not found");
    if (request.sender_id === actorId || request.recipient_user_id === actorId) return;
    if (viewer.moderator && await canReadModeratorScope(String(request.id), actorId, "deliverable")) return;
    throw new MarketplaceError(404, "media_not_found", "Media not found");
  }
  if (bucket === "verification-private") {
    const { data: verification } = await db.from("verification_cases").select("user_id").eq("storage_path", path).maybeSingle();
    if (!verification || verification.user_id !== grant.user_id) throw new MarketplaceError(404, "media_not_found", "Media not found");
    if ((grant.user_id === actorId && viewer.curated) || viewer.moderator) return;
  } else {
    const { data: item } = await db.from("portfolio_items").select("profile_id,moderation_status").eq("storage_path", path).maybeSingle();
    if (!item) throw new MarketplaceError(404, "media_not_found", "Media not found");
    const { data: profile } = await db.from("talent_profiles").select("user_id,visibility").eq("id", item.profile_id).maybeSingle();
    if (!profile || profile.user_id !== grant.user_id) throw new MarketplaceError(404, "media_not_found", "Media not found");
    const { data: owner } = await db.from("marketplace_users").select("verification_status,adult_attested_at,suspended_at,deletion_requested_at,deletion_completed_at")
      .eq("id", profile.user_id).maybeSingle();
    if (!activeVerified(owner)) throw new MarketplaceError(404, "media_not_found", "Media not found");
    if ((profile.user_id === actorId && viewer.verified) || viewer.moderator
      || (item.moderation_status === "approved" && profile.visibility === "public" && viewer.verified)) return;
  }
  throw new MarketplaceError(404, "media_not_found", "Media not found");
}

/** The signature a private object is allowed to carry: the stored bytes must agree with the grant to the
    byte, and the media type must be one this bucket was built to hold. Anything else is answered as "no
    such media", because the difference between a missing object and a mismatched grant is not the caller's
    to learn. */
async function signVerifiedObject(db: ReturnType<typeof serviceDb>, bucket: PrivateBucket, path: string) {
  const { data: object, error: objectError } = await db.rpc("marketplace_storage_object_metadata", {
    p_bucket: bucket, p_path: path,
  });
  const { data: grant } = await db.from("media_upload_grants").select("mime_type,size_bytes")
    .eq("bucket", bucket).eq("path", path).maybeSingle();
  const mimeType = typeof object?.mimeType === "string" ? object.mimeType.toLowerCase() : "";
  const allowed = bucket === "portfolio-private"
    ? ["image/jpeg", "image/png", "image/webp", "video/mp4", "video/webm"]
    : bucket === "verification-private"
      ? ["image/jpeg", "image/png", "image/webp", "application/pdf"]
      : ["image/jpeg", "image/png", "image/webp", "video/mp4", "video/webm", "application/pdf"];
  if (objectError || !object || !grant || !allowed.includes(mimeType) || mimeType !== grant.mime_type || String(object.size) !== String(grant.size_bytes)) {
    return null;
  }
  const { data, error } = await db.storage.from(bucket).createSignedUrl(path, 300);
  if (error || !data?.signedUrl) return null;
  const mediaKind = mimeType.startsWith("image/") ? "image" : mimeType.startsWith("video/") ? "video" : mimeType === "application/pdf" ? "pdf" : "file";
  return { url: data.signedUrl, mimeType, mediaKind, expiresIn: 300 };
}

export async function signDownload(request: Request): Promise<Response> {
  if (request.method !== "POST") throw new MarketplaceError(405, "method_not_allowed", "Use POST to sign a private media download");
  const actor = await getActor(request);
  const input = await readJson(request, z.object({ bucket: bucketSchema, path: pathSchema }).strict());
  if (!safePathSchema.safeParse(input.path).success) throw new MarketplaceError(404, "media_not_found", "Media not found");
  await enforceRateLimit(request, actor.id, "media.signDownload", 30);
  const db = serviceDb();
  await authorizeDownload(db, await viewerEligibility(db, actor.id), actor.id, input.bucket, input.path);
  const media = await signVerifiedObject(db, input.bucket, input.path);
  if (!media) throw new MarketplaceError(404, "media_not_found", "Media not found");
  await audit(db, actor.id, "media.download", "storage_object", `${input.bucket}:${input.path}`);
  return json({ ok: true, ...media }, 200, request);
}

// One board page lists up to 50 profiles and each tile wants its own still. media.signDownload is capped at
// 30 signatures a minute per member, so a card-per-request board runs out halfway down the page; this signs
// a page of key art in one call. Every path still passes the same authorizeDownload the one-sheet hero
// passes — a path the viewer may not open answers null rather than failing the batch, so one sample a
// moderator has not cleared cannot blank the board or leak that the file exists.
const previewBatchSchema = z.object({ paths: z.array(safePathSchema).min(1).max(25) }).strict();

export async function signPreviews(request: Request): Promise<Response> {
  if (request.method !== "POST") throw new MarketplaceError(405, "method_not_allowed", "Use POST to sign private media previews");
  const actor = await getActor(request);
  const input = await readJson(request, previewBatchSchema);
  await enforceRateLimit(request, actor.id, "media.signPreviews", 20);
  const paths = [...new Set(input.paths)];
  const db = serviceDb();
  const viewer = await viewerEligibility(db, actor.id);
  const previews: Array<{ path: string; media: Awaited<ReturnType<typeof signVerifiedObject>> }> = [];
  for (let index = 0; index < paths.length; index += 6) {
    const chunk = paths.slice(index, index + 6);
    const settled = await Promise.all(chunk.map(async (path) => {
      try {
        await authorizeDownload(db, viewer, actor.id, "portfolio-private", path);
        return { path, media: await signVerifiedObject(db, "portfolio-private", path) };
      } catch (cause) {
        if (!(cause instanceof MarketplaceError)) throw cause;
        return { path, media: null };
      }
    }));
    previews.push(...settled);
  }
  const signed = previews.filter((entry) => entry.media).length;
  if (signed) {
    await audit(db, actor.id, "media.preview", "media_batch",
      createHash("sha256").update(paths.join("\n")).digest("hex"), { count: signed });
  }
  return json({ ok: true, previews }, 200, request);
}

export async function portfolioAdd(request: Request): Promise<Response> {
  const actor = await getActor(request);
  // Own-work attach, not a public act: 0004_profile_publish still refuses publication until one of
  // these rows reaches moderation_status = approved, so requiring approval here first would leave a
  // newly registered member with nothing for the reviewer to look at.
  requireCurated(actor);
  const input = await readJson(request, z.object({
    profileId: z.string().uuid(),
    kind: z.enum(["image", "video", "link"]),
    storagePath: safePathSchema.nullable(),
    externalUrl: httpUrlSchema.nullable(),
    title: z.string().trim().min(1).max(140),
    description: z.string().trim().max(2000),
    rightsDeclared: z.literal(true),
  }).strict().refine((value) => value.kind === "link" ? Boolean(value.externalUrl) && !value.storagePath : Boolean(value.storagePath) && !value.externalUrl));
  await enforceRateLimit(request, actor.id, "portfolio.add", 20);
  const result = await transactionalMutation(request, actor.id, "marketplace_portfolio_add", input);
  return json({ ...result.body, item: toPortfolioItem(result.body.item as Record<string, unknown>) }, result.status, request);
}

export async function verificationAttach(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  if (!identityEnabled()) {
    throw new MarketplaceError(403, "policy_not_enabled", "Identity evidence upload is disabled until the approved privacy and retention policy is enabled");
  }
  const input = await readJson(request, z.object({ path: safePathSchema }).strict());
  await enforceRateLimit(request, actor.id, "verification.attach", 10);
  const result = await transactionalMutation(request, actor.id, "marketplace_verification_attach", input);
  return json({ ...result.body, verification: toVerificationCase(result.body.verification as Record<string, unknown>) }, result.status, request);
}

// Own-work management, same standing as portfolioAdd: the member is editing what is on their own listing,
// not publishing it. The RPC re-checks ownership; these guards only reject a locked or unattested session.
export async function portfolioRemove(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const input = await readJson(request, z.object({ itemId: z.string().uuid() }).strict());
  await enforceRateLimit(request, actor.id, "portfolio.remove", 20);
  const result = await transactionalMutation(request, actor.id, "marketplace_portfolio_remove", input);
  return json(result.body, result.status, request);
}

export async function portfolioReorder(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireCurated(actor);
  const input = await readJson(request, z.object({
    profileId: z.string().uuid(),
    itemIds: z.array(z.string().uuid()).min(1).max(50),
  }).strict());
  await enforceRateLimit(request, actor.id, "portfolio.reorder", 20);
  const result = await transactionalMutation(request, actor.id, "marketplace_portfolio_reorder", input);
  const rows = Array.isArray(result.body.items) ? result.body.items as Record<string, unknown>[] : [];
  return json({ ...result.body, items: rows.map(toPortfolioItem) }, result.status, request);
}

export async function portfolioModerate(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireModerator(actor);
  const input = await readJson(request, z.object({
    itemId: z.string().uuid(), decision: z.enum(["approved", "rejected"]),
    reason: z.string().trim().max(1000),
  }).strict().refine((value) => value.decision === "approved" || value.reason.length >= 3));
  await enforceRateLimit(request, actor.id, "portfolio.moderate", 30);
  const result = await transactionalMutation(request, actor.id, "marketplace_portfolio_moderate", input);
  return json({ ...result.body, item: toPortfolioItem(result.body.item as Record<string, unknown>) }, result.status, request);
}
