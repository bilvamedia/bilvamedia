import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { toModerationCase, toReview, toReviewCorrection } from "../../../marketplace/domain/mappers.ts";
import {
  blockWriteInputSchema, reportCreateInputSchema, reviewCorrectionInputSchema, reviewCreateInputSchema,
} from "../../../marketplace/schemas.ts";
import type { PublicReview } from "../../../marketplace/types.ts";
import { getActor, requireVerified } from "./_shared/auth.ts";
import { serviceDb } from "./_shared/db.ts";
import { json, queryParams, readJson } from "./_shared/http.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";

type Row = Record<string, unknown>;

export async function reviewCreate(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, reviewCreateInputSchema);
  await enforceRateLimit(request, actor.id, "review.create", 10);
  const result = await transactionalMutation(request, actor.id, "marketplace_review_create", input);
  const body = result.body as { review: Row };
  return json({ ok: true, review: toReview(body.review) }, result.status, request);
}

export async function reviewMine(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  queryParams(request, ["action"]);
  const { data, error } = await serviceDb().from("reviews").select("*")
    .eq("author_id", actor.id).order("created_at", { ascending: false }).limit(100);
  if (error) throw new MarketplaceError(500, "database_error", "The reviews could not be loaded");
  return json({ ok: true, reviews: ((data ?? []) as Row[]).map(toReview) }, 200, request);
}

// The public projection is deliberately minimal: no request, author, or subject user
// identifiers, and only reviews both sides of which the caller may discover are displayed.
// The visibility rules themselves live in SQL so the wall, profile.get and portfolio reads
// cannot drift apart.
export async function reviewList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const rawUserId = queryParams(request, ["action", "user_id"]).get("user_id") ?? "";
  const parsedUserId = zUuid(rawUserId);
  const db = serviceDb();
  const { data: subject, error: subjectError } = await db.from("talent_profiles")
    .select("id").eq("user_id", parsedUserId).maybeSingle();
  if (subjectError) throw new MarketplaceError(500, "database_error", "The profile could not be loaded");
  if (!subject) throw new MarketplaceError(404, "profile_not_found", "The profile was not found");
  const { data: visible, error: visibleError } = await db.rpc("marketplace_profile_visible_to", { p_actor: actor.id, p_profile: subject.id });
  if (visibleError) throw new MarketplaceError(500, "database_error", "The profile could not be loaded");
  if (!visible) throw new MarketplaceError(404, "profile_not_found", "The profile was not found");
  const { data: reviews, error } = await db.rpc("marketplace_public_reviews", { p_actor: actor.id, p_subject_user: parsedUserId });
  if (error) throw new MarketplaceError(500, "database_error", "The reviews could not be loaded");
  return json({ ok: true, reviews: (reviews ?? []) as PublicReview[] }, 200, request);
}

export async function reviewCorrectionRequest(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, reviewCorrectionInputSchema);
  await enforceRateLimit(request, actor.id, "review.correctionRequest", 10);
  const result = await transactionalMutation(request, actor.id, "marketplace_review_correction_request", input);
  const body = result.body as { correction: Row };
  return json({ ok: true, correction: toReviewCorrection(body.correction) }, result.status, request);
}

export async function reportCreate(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, reportCreateInputSchema);
  await enforceRateLimit(request, actor.id, "report.create", 10);
  const result = await transactionalMutation(request, actor.id, "marketplace_report_create", input);
  const body = result.body as { report: Row };
  return json({ ok: true, report: toModerationCase(body.report) }, result.status, request);
}

// block.create and block.remove share one guarded write; the route decides the action,
// so a body cannot ask for the opposite of what the caller selected.
export async function blockWrite(request: Request, routeAction: "create" | "remove"): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, blockWriteInputSchema);
  if (input.action !== routeAction) {
    throw new MarketplaceError(422, "validation_failed", "action must match the block route");
  }
  await enforceRateLimit(request, actor.id, `block.${routeAction}`, 20);
  const result = await transactionalMutation(request, actor.id, "marketplace_block_write", input);
  return json(result.body, result.status, request);
}

function zUuid(value: string): string {
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value)) {
    throw new MarketplaceError(422, "validation_failed", "user_id is invalid");
  }
  return value;
}
