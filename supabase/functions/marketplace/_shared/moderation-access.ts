import { serviceDb } from "./db.ts";

// Case-bound moderator reads. This helper never authenticates the caller: every route still runs
// getActor and requireVerified first, then checks the live role and account state here, and finally
// the grant. A collaboration participant never needs one.
export async function canReadModeratorScope(
  requestId: string,
  moderatorId: string,
  scope: "message" | "deliverable",
): Promise<boolean> {
  const db = serviceDb();
  const { data: moderator } = await db.from("marketplace_users")
    .select("id").eq("id", moderatorId).in("role", ["moderator", "admin"])
    .is("suspended_at", null).is("deletion_requested_at", null).is("deletion_completed_at", null).maybeSingle();
  if (!moderator) return false;
  const { data: request } = await db.from("requests").select("status").eq("id", requestId).maybeSingle();
  if (request?.status !== "disputed") return false;
  const { data: grant } = await db.from("moderator_message_access")
    .select("id,moderation_cases!inner(status)")
    .eq("request_id", requestId).eq("moderator_id", moderatorId).eq("scope", scope)
    .is("revoked_at", null).gt("expires_at", new Date().toISOString())
    .in("moderation_cases.status", ["open", "reviewing"]).limit(1).maybeSingle();
  return Boolean(grant);
}
