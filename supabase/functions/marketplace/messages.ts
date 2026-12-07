import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { toMarketplaceMessage } from "../../../marketplace/domain/mappers.ts";
import { messageSendInputSchema } from "../../../marketplace/schemas.ts";
import { getActor, requireVerified } from "./_shared/auth.ts";
import { serviceDb } from "./_shared/db.ts";
import { json, readJson, requestIdParam } from "./_shared/http.ts";
import { canReadModeratorScope } from "./_shared/moderation-access.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";

async function conversationFor(id: string, actorId: string, role: string) {
  const db = serviceDb();
  const { data, error } = await db.from("requests").select("id,sender_id,recipient_user_id,status").eq("id", id).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be completed");
  if (!data) throw new MarketplaceError(403, "forbidden", "You are not a participant in this conversation");
  const participant = data.sender_id === actorId || data.recipient_user_id === actorId;
  const granted = !participant && ["moderator", "admin"].includes(role) && data.status === "disputed"
    && await canReadModeratorScope(id, actorId, "message");
  if (!participant && !granted) {
    // A disputed collaboration is the only state where a message grant can exist, so the refusal
    // names the grant only where a grant is actually the way in.
    if (data.status === "disputed") {
      throw new MarketplaceError(403, "message_access_required", "A current moderator message-access grant is required");
    }
    throw new MarketplaceError(403, "forbidden", "You are not a participant in this conversation");
  }
  const conversation = await db.from("conversations").select("id").eq("request_id", id).maybeSingle();
  if (conversation.error || !conversation.data) throw new MarketplaceError(404, "request_not_found", "The conversation was not found");
  return conversation.data.id as string;
}

export async function messageList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireVerified(actor);
  const id = requestIdParam(request);
  const conversationId = await conversationFor(id, actor.id, actor.role);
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
