import { createHash, createHmac } from "node:crypto";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { z } from "npm:zod@3.25.76";
import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import type { SessionUser } from "../../../marketplace/types.ts";
import { getActor, requireModerator } from "./_shared/auth.ts";
import { serviceDb } from "./_shared/db.ts";
import { json, readJson } from "./_shared/http.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";

type AccessRequestStatus = "pending" | "approved" | "rejected";
type InvitationStatus = "issued" | "accepted" | "revoked" | "expired";
type AccessRequestRow = {
  id: string;
  email: string;
  role: string;
  city: string;
  status: AccessRequestStatus;
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
};
type InvitationRow = {
  id: string;
  status: InvitationStatus;
  expires_at: string;
  accepted_at: string | null;
  created_at: string;
};

const email = z.string().trim().toLowerCase().email().max(254);

function toAccessRequest(row: AccessRequestRow) {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    city: row.city,
    status: row.status,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
  };
}

function toInvitation(row: InvitationRow) {
  const expiresAt = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresAt)) {
    throw new MarketplaceError(500, "database_error", "The request could not be completed");
  }
  return {
    id: row.id,
    status: row.status === "issued" && expiresAt <= Date.now() ? "expired" : row.status,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
  };
}

function paginationInteger(raw: string | null, fallback: number, name: string, minimum: number, maximum: number): number {
  if (raw === null) return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new MarketplaceError(422, "validation_failed", `${name}: Expected a positive base-10 integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new MarketplaceError(422, "validation_failed", `${name}: Integer is outside the supported range`);
  }
  return value;
}

function idempotencyKey(request: Request): string {
  const key = request.headers.get("Idempotency-Key");
  if (!key || key.length < 8 || key.length > 128) {
    throw new MarketplaceError(422, "idempotency_key_required", "Idempotency-Key must contain 8 to 128 characters");
  }
  return key;
}

export function invitationCreateResponse(
  result: { status: number; body: Record<string, unknown> },
  token: string,
  tokenHash: string,
): Record<string, unknown> {
  const { tokenHash: persistedHash, ...body } = result.body;
  if (persistedHash !== tokenHash) {
    throw new MarketplaceError(409, "idempotency_conflict", "The original invitation token is no longer available; create a new invitation");
  }
  return { ...body, token };
}

export async function accessRequest(request: Request): Promise<Response> {
  const input = await readJson(request, z.object({
    requestKey: z.string().uuid(),
    email,
    role: z.string().trim().min(1).max(80),
    city: z.string().trim().min(1).max(100),
  }).strict());
  await enforceRateLimit(request, null, "access.request", 5, 3600);
  const result = await transactionalMutation(request, null, "marketplace_access_request", input);
  return json(result.body, result.status, request);
}

export async function accessList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireModerator(actor);
  const url = new URL(request.url);
  const limit = paginationInteger(url.searchParams.get("limit"), 20, "limit", 1, 50);
  const cursor = paginationInteger(url.searchParams.get("cursor"), 1, "cursor", 1, Number.MAX_SAFE_INTEGER);
  const offset = (cursor - 1) * limit;
  if (!Number.isSafeInteger(offset) || offset + limit - 1 > Number.MAX_SAFE_INTEGER) {
    throw new MarketplaceError(422, "validation_failed", "cursor: Pagination offset is outside the supported range");
  }
  const { data, error } = await serviceDb()
    .from("access_requests")
    .select("id,email,role,city,status,reviewed_by,reviewed_at,created_at")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limit - 1);
  if (error) throw new MarketplaceError(500, "database_error", "The request could not be completed");
  const rows = (data ?? []) as unknown as AccessRequestRow[];
  return json({
    ok: true,
    accessRequests: rows.map(toAccessRequest),
    nextCursor: rows.length === limit && cursor < Number.MAX_SAFE_INTEGER ? cursor + 1 : null,
  }, 200, request);
}

export async function accessDecide(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireModerator(actor);
  const input = await readJson(request, z.object({
    accessRequestId: z.string().uuid(),
    decision: z.enum(["approved", "rejected"]),
  }).strict());
  await enforceRateLimit(request, actor.id, "access.decide", 60, 3600);
  const result = await transactionalMutation(request, actor.id, "marketplace_access_decide", input);
  return json(result.body, result.status, request);
}

export async function invitationCreate(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireModerator(actor);
  const input = await readJson(request, z.object({
    email,
    expiresInDays: z.number().int().min(1).max(30).default(7),
  }).strict());
  await enforceRateLimit(request, actor.id, "invitation.create", 30, 3600);
  const secret = Deno.env.get("INVITATION_TOKEN_SECRET");
  if (!secret || new TextEncoder().encode(secret).byteLength < 32) {
    throw new MarketplaceError(500, "configuration_error", "Invitation signing configuration is incomplete");
  }
  const key = idempotencyKey(request);
  const token = createHmac("sha256", secret).update(`${actor.id}:${key}`).digest("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const result = await transactionalMutation(request, actor.id, "marketplace_invitation_write", {
    action: "create", email: input.email, tokenHash, expiresInDays: input.expiresInDays,
  });
  return json(invitationCreateResponse(result, token, tokenHash), result.status, request);
}

export async function invitationAccept(request: Request): Promise<Response> {
  const actor = await getActor(request);
  const input = await readJson(request, z.object({
    token: z.string().trim().regex(/^[A-Za-z0-9_-]{32,128}$/, "Invitation token format is invalid"),
  }).strict());
  await enforceRateLimit(request, actor.id, "invitation.accept", 10, 3600);
  const tokenHash = createHash("sha256").update(input.token).digest("hex");
  const result = await transactionalMutation(request, actor.id, "marketplace_invitation_write", { action: "accept", tokenHash });
  return json(result.body, result.status, request);
}

export async function invitationStatusForActor(
  actor: Pick<SessionUser, "id" | "email" | "invitedAt">,
  db: SupabaseClient,
  request: Request,
): Promise<Response> {
  const columns = "id,status,expires_at,accepted_at,created_at";
  const [acceptedResult, emailResult] = await Promise.all([
    db.from("invitations").select(columns).eq("accepted_by", actor.id)
      .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle(),
    db.from("invitations").select(columns).eq("email", actor.email.toLowerCase())
      .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (acceptedResult.error || emailResult.error) {
    throw new MarketplaceError(500, "database_error", "The request could not be completed");
  }
  const rows = [acceptedResult.data, emailResult.data]
    .filter((row): row is InvitationRow => row !== null)
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at) || right.id.localeCompare(left.id));
  const data = rows[0] ?? null;
  return json({
    ok: true,
    invited: Boolean(actor.invitedAt),
    invitation: data ? toInvitation(data as unknown as InvitationRow) : null,
  }, 200, request);
}

export async function invitationStatus(request: Request): Promise<Response> {
  const actor = await getActor(request);
  return invitationStatusForActor(actor, serviceDb(), request);
}

export async function invitationRevoke(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireModerator(actor);
  const input = await readJson(request, z.object({
    invitationId: z.string().uuid(),
  }).strict());
  await enforceRateLimit(request, actor.id, "invitation.revoke", 60, 3600);
  const result = await transactionalMutation(request, actor.id, "marketplace_invitation_write", { action: "revoke", ...input });
  return json(result.body, result.status, request);
}
