import { z } from "npm:zod@3.25.76";
import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import { toPrivacyExport } from "../../../marketplace/domain/mappers.ts";
import { privacyDeletionInputSchema } from "../../../marketplace/schemas.ts";
import { bearerToken } from "./_shared/auth.ts";
import { serviceDb } from "./_shared/db.ts";
import { correlationId, json, queryParams, readJson } from "./_shared/http.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { getPrivacyActor } from "./_shared/privacy-auth.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";

const exportColumns = "id,status,expires_at,error_type,created_at,completed_at";

function exportIdParam(request: Request): string {
  const raw = queryParams(request, ["action", "export_id"]).get("export_id") ?? "";
  const parsed = z.string().uuid().safeParse(raw);
  if (!parsed.success) throw new MarketplaceError(422, "export_id_required", "export_id must be a valid UUID");
  return parsed.data;
}

export async function privacySession(request: Request): Promise<Response> {
  const actor = await getPrivacyActor(request);
  return json({ ok: true, user: actor }, 200, request);
}

export async function exportRequest(request: Request): Promise<Response> {
  const actor = await getPrivacyActor(request);
  await enforceRateLimit(request, actor.id, "privacy.exportRequest", 3);
  const result = await transactionalMutation(request, actor.id, "marketplace_privacy_export_request", {});
  const body = result.body as { export: Record<string, unknown> };
  return json({ ...body, export: toPrivacyExport(body.export) }, result.status, request);
}

export async function exportStatus(request: Request): Promise<Response> {
  const actor = await getPrivacyActor(request);
  const db = serviceDb();
  if (new URL(request.url).searchParams.has("export_id")) {
    const { data, error } = await db.from("privacy_exports").select(exportColumns)
      .eq("id", exportIdParam(request)).eq("user_id", actor.id).maybeSingle();
    if (error) throw new MarketplaceError(500, "database_error", "The export could not be loaded");
    if (!data) throw new MarketplaceError(404, "export_not_found", "Export not found");
    return json({ ok: true, export: toPrivacyExport(data) }, 200, request);
  }
  const { data, error } = await db.from("privacy_exports").select(exportColumns).eq("user_id", actor.id)
    .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(10);
  if (error) throw new MarketplaceError(500, "database_error", "The exports could not be loaded");
  return json({ ok: true, exports: (data ?? []).map(toPrivacyExport) }, 200, request);
}

export async function exportDownload(request: Request): Promise<Response> {
  const actor = await getPrivacyActor(request);
  const db = serviceDb();
  const { data, error } = await db.from("privacy_exports").select("*")
    .eq("id", exportIdParam(request)).eq("user_id", actor.id).maybeSingle();
  if (error) throw new MarketplaceError(500, "database_error", "The export could not be loaded");
  // Another member's identifier must not resolve at all, while the owner learns the export
  // is simply not downloadable.
  if (!data) throw new MarketplaceError(404, "export_not_found", "Export not found");
  if (data.status !== "ready" || !data.storage_path || !data.expires_at
    || new Date(data.expires_at).getTime() <= Date.now()) {
    throw new MarketplaceError(404, "export_not_ready", "The export is not ready or has expired");
  }
  const signed = await db.storage.from("exports-private").createSignedUrl(String(data.storage_path), 300);
  if (signed.error || !signed.data?.signedUrl) throw new MarketplaceError(404, "export_not_found", "Export file not found");
  return json({ ok: true, url: signed.data.signedUrl, expiresIn: 300 }, 200, request);
}

export async function deletionRequest(request: Request): Promise<Response> {
  const actor = await getPrivacyActor(request);
  const input = await readJson(request, privacyDeletionInputSchema);
  const result = await transactionalMutation(request, actor.id, "marketplace_account_deletion_request", input);
  // The RPC already stamps sessions_revoked_at, which is what every entry point enforces, so a
  // failed Auth-side logout cannot undo the request: it only delays real token invalidation, and
  // the finalize job carries authBanRequired for the worker to finish the revocation.
  const { error } = await serviceDb().auth.admin.signOut(bearerToken(request), "global");
  if (error) {
    console.error("privacy_session_revocation_pending", JSON.stringify({ userId: actor.id, authCode: error.name }));
    // A log line nobody reads cannot carry a privacy obligation, and the request is already committed
    // so a thrown 503 would report a failure that did not happen. The durable record makes the window
    // in which the old tokens still verify visible to an operator and to the worker that holds
    // authBanRequired on the finalize job.
    //
    // That record is itself a write, so it must not be able to undo the response it exists to explain:
    // a dropped insert is logged and swallowed, because the 202 is true either way. subject_type follows
    // the marketplace_user taxonomy the SQL lifecycle rows use (0010_privacy.sql:259, :287, :643), so an
    // operator filtering the account-lifecycle family finds this row instead of missing exactly it.
    try {
      const audit = await serviceDb().from("audit_events").insert({
        actor_id: actor.id, action: "privacy.session_revocation_pending", subject_type: "marketplace_user",
        subject_id: actor.id, metadata: { authCode: error.name }, correlation_id: correlationId(request),
      });
      if (audit.error) {
        console.error("privacy_session_revocation_audit_dropped",
          JSON.stringify({ userId: actor.id, auditCode: audit.error.code ?? String(audit.error.message).slice(0, 120) }));
      }
    } catch (auditFault) {
      console.error("privacy_session_revocation_audit_dropped",
        JSON.stringify({ userId: actor.id, auditCode: String(auditFault).slice(0, 120) }));
    }
  }
  return json(result.body, result.status, request);
}

export async function deletionCancel(request: Request): Promise<Response> {
  const actor = await getPrivacyActor(request);
  const result = await transactionalMutation(request, actor.id, "marketplace_account_deletion_cancel", {});
  return json(result.body, result.status, request);
}
