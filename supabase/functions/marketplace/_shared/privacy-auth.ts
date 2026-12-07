import { MarketplaceError } from "../../../../marketplace/domain/errors.ts";
import { toSessionUser } from "../../../../marketplace/domain/mappers.ts";
import type { SessionUser } from "../../../../marketplace/types.ts";
import { bearerToken, requireUnrevokedSession } from "./auth.ts";
import { serviceDb } from "./db.ts";

// Every collaboration entry point refuses an account that has asked to be deleted, so the privacy
// shell deliberately keeps that window usable: it is the only way back out of a deletion request.
export async function getPrivacyActor(request: Request): Promise<SessionUser> {
  const token = bearerToken(request);
  const db = serviceDb();
  const { data: auth, error: authError } = await db.auth.getUser(token);
  if (authError || !auth.user) throw new MarketplaceError(401, "unauthorized", "Sign in is required");
  const { data: member, error } = await db.from("marketplace_users").select("*").eq("id", auth.user.id).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The account could not be loaded");
  if (!member || member.deletion_completed_at) throw new MarketplaceError(403, "account_unavailable", "This account is closed");
  await requireUnrevokedSession(db, auth.user.id, token, member.sessions_revoked_at);
  return toSessionUser(member);
}
