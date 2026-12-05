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

export async function requestGet(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const id = requestIdParam(request);
  const row = await visibleRequest(request, actor.id, id);
  return json({ ok: true, request: toMarketplaceRequest(row) }, 200, request);
}

export async function requestTransition(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, requestTransitionInputSchema);
  const result = await transactionalMutation(request, actor.id, "marketplace_request_transition", input);
  const body = result.body as { request: Record<string, unknown>; cancellationPending?: boolean };
  return json({ ...body, request: toMarketplaceRequest(body.request) }, result.status, request);
}
