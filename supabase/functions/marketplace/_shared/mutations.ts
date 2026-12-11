import { createHash } from "node:crypto";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { MarketplaceError } from "../../../../marketplace/domain/errors.ts";
import { correlationId } from "./http.ts";
import { serviceDb } from "./db.ts";

const codes: Record<string, [number, string]> = {
  verification_required: [403, "Adult verification, identity approval, and an active account are required"],
  forbidden: [403, "This action is not available to your account"],
  not_found: [404, "The requested record was not found"],
  version_conflict: [409, "The record changed before this action was applied"],
  request_exists: [409, "An open request already exists for this brief and profile"],
  request_not_found: [404, "The request was not found"],
  brief_not_found: [404, "The brief was not found"],
  profile_unavailable: [409, "This profile is not currently available for this collaboration"],
  profile_not_found: [404, "The profile was not found"],
  portfolio_not_found: [404, "The portfolio item was not found"],
  media_not_authorized: [403, "This media file is not available to your account"],
  media_missing: [409, "The uploaded media file could not be verified"],
  media_immutable: [409, "Attached media cannot be replaced; upload a new file"],
  blocked: [403, "A blocked account cannot perform this action"],
  invalid_transition: [409, "This action is not valid for the current status"],
  idempotency_conflict: [409, "This key was already used for a different request"],
  active_agreement_required: [409, "A signed agreement is required"],
  invalid_submission: [422, "The submission does not meet the agreement"],
  slug_taken: [409, "That profile URL is already in use"],
  profile_required: [409, "Create your professional profile before continuing"],
  verification_locked: [409, "A moderator must reset this rejected verification case"],
  publication_required: [409, "At least one approved work sample is required before publication"],
  rate_limited: [429, "Too many requests; try again later"],
  review_exists: [409, "You already reviewed this collaboration"],
  collaboration_incomplete: [409, "Both parties must complete the review step"],
  active_collaboration: [409, "Close every open collaboration before continuing"],
  confirmation_mismatch: [422, "Enter the account email exactly"],
  export_pending: [409, "An export is already being prepared"],
  already_hidden: [409, "This item is already under an active takedown"],
  deletion_grace: [409, "The seven-day cancellation window has not ended"],
  correction_pending: [409, "A correction is already awaiting review"],
  report_exists: [409, "You already have an open report for this item"],
  account_unavailable: [403, "This account is closed or pending deletion"],
  attestation_required: [403, "An adult with an active account is required"],
  invitation_required: [403, "Invite this verified adult before sending a request"],
  policy_not_enabled: [403, "Identity evidence upload is disabled until the approved policy is enabled"],
  export_not_found: [404, "Export not found"],
  export_not_ready: [404, "The export is not ready or has expired"],
  unsupported_media: [422, "This file type is not allowed"],
  unsupported_bucket: [422, "This media bucket is not supported"],
  revision_limit: [422, "This submission has reached the agreed revision limit"],
  session_revoked: [401, "Sign in again to continue"],
};

function mapDatabaseError(error: { code?: string; message: string }): MarketplaceError {
  const code = Object.keys(codes).find((key) => error.message.startsWith(`${key}:`));
  if (code) {
    const [status, message] = codes[code];
    return new MarketplaceError(status, code, message);
  }
  if (error.code === "23505") return new MarketplaceError(409, "conflict", "This record already exists");
  return new MarketplaceError(500, "database_error", "The request could not be completed");
}

export async function transactionalMutation<T extends Record<string, unknown>>(
  request: Request,
  actorId: string | null,
  rpcName: "marketplace_account_attest_adult" | "marketplace_access_request" | "marketplace_access_decide" | "marketplace_invitation_write" | "marketplace_profile_upsert" | "marketplace_profile_publish" | "marketplace_verification_create" | "marketplace_portfolio_add" | "marketplace_portfolio_remove" | "marketplace_portfolio_reorder" | "marketplace_verification_attach" | "marketplace_portfolio_moderate" | "marketplace_brief_create" | "marketplace_brief_invite" | "marketplace_request_create" | "marketplace_request_transition" | "marketplace_request_complete" | "marketplace_message_send" | "marketplace_agreement_sign" | "marketplace_agreement_amend" | "marketplace_submission_create" | "marketplace_submission_replace" | "marketplace_review_create" | "marketplace_report_create" | "marketplace_block_write" | "marketplace_review_correction_request" | "marketplace_review_correction_decide" | "marketplace_privacy_export_request" | "marketplace_account_deletion_request" | "marketplace_account_deletion_cancel" | "marketplace_account_deletion_finalize" | "marketplace_content_takedown" | "marketplace_message_grant" | "marketplace_message_grant_revoke" | "marketplace_verification_decide" | "marketplace_verification_reset" | "marketplace_portfolio_decide" | "marketplace_report_resolve" | "marketplace_admin_dispute_resolve" | "marketplace_user_suspend" | "marketplace_admin_notification_create" | "marketplace_admin_job_requeue",
  payload: T,
  db: SupabaseClient = serviceDb(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const key = actorId === null && rpcName === "marketplace_access_request"
    ? String(payload.requestKey ?? "")
    : request.headers.get("Idempotency-Key");
  if (!key || key.length < 8 || key.length > 128) {
    throw new MarketplaceError(422, "idempotency_key_required", "Idempotency-Key must contain 8 to 128 characters");
  }
  const requestHash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const { data, error } = await db.rpc(rpcName, {
    p_actor: actorId, p_route: rpcName, p_key: key, p_request_hash: requestHash,
    p_payload: payload, p_correlation_id: correlationId(request),
  });
  if (error) throw mapDatabaseError(error);
  return data as { status: number; body: Record<string, unknown> };
}
