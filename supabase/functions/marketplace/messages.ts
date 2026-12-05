import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { toMarketplaceMessage } from "../../../marketplace/domain/mappers.ts";
import { messageSendInputSchema } from "../../../marketplace/schemas.ts";
import { getActor, requireVerified } from "./_shared/auth.ts";
import { serviceDb } from "./_shared/db.ts";
import { json, readJson, requestIdParam } from "./_shared/http.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";

async function participant(request: Request, actorId: string, id: string) {
  const { data, error } = await serviceDb().from("requests").select("id,sender_id,recipient_user_id").eq("id", id).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be completed");
  if (!data || (data.sender_id !== actorId && data.recipient_user_id !== actorId)) {
    throw new MarketplaceError(403, "forbidden", "You are not a participant in this conversation");
  }
  const conversation = await serviceDb().from("conversations").select("id").eq("request_id", id).maybeSingle();
  if (conversation.error || !conversation.data) throw new MarketplaceError(404, "request_not_found", "The conversation was not found");
  return conversation.data.id as string;
}

export async function messageList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const id = requestIdParam(request);
  const conversationId = await participant(request, actor.id, id);
  const { data, error } = await serviceDb().from("messages").select("*").eq("conversation_id", conversationId)
    .order("created_at", { ascending: true }).order("id", { ascending: true }).limit(500);
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be completed");
  return json({ ok: true, messages: (data ?? []).map(toMarketplaceMessage) }, 200, request);
}

export async function messageSend(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const input = await readJson(request, messageSendInputSchema);
  await enforceRateLimit(request, actor.id, "message.send", 60);
  const result = await transactionalMutation(request, actor.id, "marketplace_message_send", input);
  const body = result.body as { message: Record<string, unknown> };
  return json({ ...body, message: toMarketplaceMessage(body.message) }, result.status, request);
}
