import { MarketplaceError } from "../../../../marketplace/domain/errors.ts";
import { toSessionUser } from "../../../../marketplace/domain/mappers.ts";
import type { SessionUser } from "../../../../marketplace/types.ts";
import { serviceDb } from "./db.ts";

function sessionId(token: string): string | null {
  try {
    const part = token.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
    const padded = part.padEnd(Math.ceil(part.length / 4) * 4, "=");
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))));
    return typeof payload.session_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.session_id)
      ? payload.session_id : null;
  } catch { return null; }
}

export async function requireUnrevokedSession(db: ReturnType<typeof serviceDb>, userId: string, token: string, revokedAt: string | null): Promise<void> {
  const id = sessionId(token);
  if (!id) throw new MarketplaceError(401, "session_revoked", "Sign in again to continue");
  const { data, error } = await db.rpc("marketplace_session_is_unrevoked", {
    p_user_id: userId,
    p_session_id: id,
    p_sessions_revoked_at: revokedAt,
  });
  if (error || data !== true) {
    throw new MarketplaceError(401, "session_revoked", "Sign in again to continue");
  }
}

export function bearerToken(request: Request): string {
  const token = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!token) throw new MarketplaceError(401, "unauthorized", "Sign in is required");
  return token;
}

export async function getActor(request: Request): Promise<SessionUser> {
  const token = bearerToken(request);
  const db = serviceDb();
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) throw new MarketplaceError(401, "unauthorized", "Your session is invalid or expired");

  const { data: member, error: memberError } = await db
    .from("marketplace_users")
    .select("id,email,role,verification_status,adult_attested_at,invited_at,suspended_at,sessions_revoked_at,deletion_requested_at,deletion_completed_at")
    .eq("id", data.user.id)
    .single();

  if (memberError || !member) throw new MarketplaceError(403, "membership_missing", "Marketplace membership is missing");
  if (member.deletion_requested_at || member.deletion_completed_at) throw new MarketplaceError(403, "account_unavailable", "This account is closed");
  if (member.suspended_at) throw new MarketplaceError(403, "account_suspended", "This account is suspended");
  await requireUnrevokedSession(db, data.user.id, token, member.sessions_revoked_at);

  return toSessionUser(member);
}

export function requireCurated(actor: SessionUser): void {
  if (!actor.adultAttestedAt || !actor.invitedAt || actor.suspendedAt || actor.deletionRequestedAt || actor.deletionCompletedAt) {
    throw new MarketplaceError(403, "invitation_required", "Invitation, adult attestation, and an active account are required");
  }
}

export function requireVerified(actor: SessionUser): void {
  if (!actor.adultAttestedAt || !actor.invitedAt || actor.verificationStatus !== "approved" || actor.suspendedAt || actor.deletionRequestedAt || actor.deletionCompletedAt) {
    throw new MarketplaceError(403, "verification_required", "Invitation, adult verification, identity approval, and an active account are required");
  }
}

export function requireModerator(actor: SessionUser): void {
  requireVerified(actor);
  if (actor.role !== "moderator" && actor.role !== "admin") {
    throw new MarketplaceError(403, "forbidden", "Moderator access is required");
  }
}
