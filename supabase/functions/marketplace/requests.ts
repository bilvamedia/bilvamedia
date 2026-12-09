import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { toMarketplaceRequest } from "../../../marketplace/domain/mappers.ts";
import { requestCreateInputSchema, requestTransitionInputSchema } from "../../../marketplace/schemas.ts";
import { getActor, requireVerified } from "./_shared/auth.ts";
import { serviceDb } from "./_shared/db.ts";
import { json, queryParams, readJson, requestIdParam } from "./_shared/http.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";

function databaseFailure(error: { message?: string }): never {
  const message = error.message ?? "";
  if (message.startsWith("request_not_found:")) {
    throw new MarketplaceError(404, "request_not_found", "The request was not found");
  }
  if (message.startsWith("forbidden:")) {
    throw new MarketplaceError(403, "forbidden", "You are not a participant in this request");
  }
  throw new MarketplaceError(500, "database_error", "The request could not be completed");
}

async function visibleRequest(request: Request, actorId: string, id: string) {
  const { data, error } = await serviceDb().from("requests").select("*")
    .eq("id", id).or(`sender_id.eq.${actorId},recipient_user_id.eq.${actorId}`).maybeSingle();
  if (error) databaseFailure(error);
  if (!data) throw new MarketplaceError(404, "request_not_found", "The request was not found");
  return data;
}

export async function requestCreate(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, requestCreateInputSchema);
  await enforceRateLimit(request, actor.id, "request.create", 20);
  const result = await transactionalMutation(request, actor.id, "marketplace_request_create", input);
  const body = result.body as { request: Record<string, unknown> };
  return json({ ...body, request: toMarketplaceRequest(body.request) }, result.status, request);
}

export async function requestList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  queryParams(request, ["action"]);
  const { data, error } = await serviceDb().from("requests").select("*")
    .or(`sender_id.eq.${actor.id},recipient_user_id.eq.${actor.id}`)
    .order("updated_at", { ascending: false }).order("id", { ascending: true }).limit(200);
  if (error) databaseFailure(error);
  return json({ ok: true, requests: (data ?? []).map(toMarketplaceRequest) }, 200, request);
}

// A block in either direction stops messages, so both rows of a mutual block are expected here:
// maybeSingle would turn the second one into a database error. Shared with the completion response
// in agreements.ts because every representation the composer reads has to carry the same answer.
export async function hasBlockBetween(a: string, b: string) {
  const { data, error } = await serviceDb().from("blocks").select("blocker_id")
    .in("blocker_id", [a, b]).in("blocked_id", [a, b]).limit(1);
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be completed");
  return (data ?? []).length > 0;
}

export async function requestGet(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const id = requestIdParam(request);
  const row = await visibleRequest(request, actor.id, id);
  const value = toMarketplaceRequest(row);
  // The composer needs the block before the member presses Send, because the server refuses the
  // send either way and a disabled control explains that without a failed request.
  const messagingBlocked = await hasBlockBetween(value.senderId, value.recipientUserId);
  return json({ ok: true, request: { ...value, messagingBlocked } }, 200, request);
}

export async function requestTransition(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, requestTransitionInputSchema);
  const result = await transactionalMutation(request, actor.id, "marketplace_request_transition", input);
  const body = result.body as { request: Record<string, unknown>; cancellationPending?: boolean };
  const value = toMarketplaceRequest(body.request);
  // The composer keeps its disabled state from this response, so a transition must not return a
  // representation that silently drops the block the read at requestGet reported.
  return json({ ...body, request: { ...value, messagingBlocked: await hasBlockBetween(value.senderId, value.recipientUserId) } }, result.status, request);
}
