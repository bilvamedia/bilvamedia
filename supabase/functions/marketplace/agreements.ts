import { z } from "npm:zod@3.25.76";
import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { toAgreement, toMarketplaceRequest, toSubmission, toSubmissionFile } from "../../../marketplace/domain/mappers.ts";
import {
  agreementTermsForMode, requestCompleteInputSchema,
  submissionCreateInputSchema, submissionReplaceInputSchema,
} from "../../../marketplace/schemas.ts";
import { getActor, requireVerified } from "./_shared/auth.ts";
import { serviceDb } from "./_shared/db.ts";
import { json, readJson, requestIdParam } from "./_shared/http.ts";
import { canReadModeratorScope } from "./_shared/moderation-access.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";
import { hasBlockBetween } from "./requests.ts";

// Shape-strict base for sign/amend bodies: the mode-specific deep validation of
// terms happens here at the HTTP boundary (422 invalid_submission, never 500)
// and again independently inside the RPC before any state or reservation.
const agreementActionInputSchema = z.object({
  requestId: z.string().uuid(),
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  terms: z.unknown().refine((value) => value !== undefined, "terms is required"),
}).strict();

type Row = Record<string, unknown>;

async function loadMutableRequest(actorId: string, requestId: string): Promise<Row> {
  const { data, error } = await serviceDb().from("requests").select("*").eq("id", requestId).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be loaded");
  if (!data) throw new MarketplaceError(404, "request_not_found", "The request was not found");
  if (data.sender_id !== actorId && data.recipient_user_id !== actorId) {
    throw new MarketplaceError(403, "forbidden", "You are not a participant in this request");
  }
  return data as Row;
}

async function briefMode(briefId: string): Promise<"skill_exchange" | "barter" | "paid"> {
  const { data, error } = await serviceDb().from("briefs")
    .select("collaboration_mode").eq("id", briefId).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The brief could not be loaded");
  if (!data?.collaboration_mode) throw new MarketplaceError(404, "request_not_found", "The request was not found");
  return data.collaboration_mode as "skill_exchange" | "barter" | "paid";
}

function assertTermsMatch(mode: "skill_exchange" | "barter" | "paid", terms: unknown): void {
  const parsed = agreementTermsForMode(mode).safeParse(terms);
  if (!parsed.success) {
    throw new MarketplaceError(422, "invalid_submission", "Agreement terms do not match the brief's collaboration mode");
  }
}

async function visibleRequest(
  actorId: string, id: string, allowDeliverableGrant = false, role = "member",
): Promise<Row> {
  const { data, error } = await serviceDb().from("requests").select("*").eq("id", id).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be loaded");
  if (!data) throw new MarketplaceError(404, "request_not_found", "The request was not found");
  if (data.sender_id === actorId || data.recipient_user_id === actorId) return data as Row;
  // A deliverable grant is the only non-participant path, and only the delivery list opts in:
  // agreement reads and every mutation stay participant-only.
  if (allowDeliverableGrant && ["moderator", "admin"].includes(role)
    && await canReadModeratorScope(id, actorId, "deliverable")) return data as Row;
  throw new MarketplaceError(404, "request_not_found", "The request was not found");
}

async function agreementMutation(
  request: Request, action: "agreement.sign" | "agreement.amend", limit: number,
): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, agreementActionInputSchema);
  const row = await loadMutableRequest(actor.id, input.requestId);
  assertTermsMatch(await briefMode(String(row.brief_id)), input.terms);
  await enforceRateLimit(request, actor.id, action, limit);
  const rpc = action === "agreement.sign" ? "marketplace_agreement_sign" : "marketplace_agreement_amend";
  const result = await transactionalMutation(request, actor.id, rpc, input);
  const body = result.body as { agreement: Row };
  return json({ ...body, agreement: toAgreement(body.agreement) }, result.status, request);
}

export function agreementSign(request: Request): Promise<Response> {
  return agreementMutation(request, "agreement.sign", 20);
}

export function agreementAmend(request: Request): Promise<Response> {
  return agreementMutation(request, "agreement.amend", 10);
}

export async function agreementGet(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const id = requestIdParam(request);
  await visibleRequest(actor.id, id);
  const { data, error } = await serviceDb().from("agreements").select("*")
    .eq("request_id", id).order("version", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The agreement could not be loaded");
  return json({ ok: true, agreement: data ? toAgreement(data as Row) : null }, 200, request);
}

export async function submissionCreate(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, submissionCreateInputSchema);
  await enforceRateLimit(request, actor.id, "submission.create", 20);
  const result = await transactionalMutation(request, actor.id, "marketplace_submission_create", input);
  const body = result.body as { submission: Row & { files?: Row[] } };
  const { files, ...row } = body.submission;
  return json({ ...body, submission: toSubmission(row, (files ?? []).map(toSubmissionFile)) }, result.status, request);
}

export async function submissionReplace(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, submissionReplaceInputSchema);
  await enforceRateLimit(request, actor.id, "submission.replace", 20);
  const result = await transactionalMutation(request, actor.id, "marketplace_submission_replace", input);
  const body = result.body as { submission: Row & { files?: Row[] } };
  const { files, ...row } = body.submission;
  return json({ ...body, submission: toSubmission(row, (files ?? []).map(toSubmissionFile)) }, result.status, request);
}

export async function submissionList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const id = requestIdParam(request);
  await visibleRequest(actor.id, id, true, actor.role);
  // Bounded defensively: revision limits keep history far below this, but a
  // hand-written or legacy row must not turn the list into an unbounded read.
  // `version` is per-agreement, so it cannot be the primary key: the live (unreplaced) row sorts
  // first and the archived tail is chronological, which makes the dropped rows provably oldest.
  const { data, error } = await serviceDb().from("submissions").select("*")
    .eq("request_id", id)
    .order("replaced_at", { ascending: false, nullsFirst: true })
    .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(100);
  if (error) throw new MarketplaceError(500, "database_error", "The submissions could not be loaded");
  const rows = (data ?? []) as Row[];
  const filesBySubmission = new Map<string, Row[]>();
  if (rows.length > 0) {
    const { data: fileRows, error: filesError } = await serviceDb().from("submission_files").select("*")
      .in("submission_id", rows.map((row) => String(row.id)))
      .order("storage_path", { ascending: true }).order("id", { ascending: true });
    if (filesError) throw new MarketplaceError(500, "database_error", "The submission files could not be loaded");
    for (const file of (fileRows ?? []) as Row[]) {
      const key = String(file.submission_id);
      filesBySubmission.set(key, [...(filesBySubmission.get(key) ?? []), file]);
    }
  }
  return json({
    ok: true,
    submissions: rows.map((row) => toSubmission(row, (filesBySubmission.get(String(row.id)) ?? []).map(toSubmissionFile))),
  }, 200, request);
}

export async function requestComplete(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, requestCompleteInputSchema);
  await enforceRateLimit(request, actor.id, "request.complete", 30);
  const result = await transactionalMutation(request, actor.id, "marketplace_request_complete", input);
  const body = result.body as { request: Row };
  const value = toMarketplaceRequest(body.request);
  // Same representation rule as requestTransition: the completion body is what the composer reads next.
  return json({ ...body, request: { ...value, messagingBlocked: await hasBlockBetween(value.senderId, value.recipientUserId) } }, result.status, request);
}
