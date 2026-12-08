import { createHash } from "node:crypto";
import { createClient } from "npm:@supabase/supabase-js@2";
import { claimJobWithToken, completeJob, deferJob, failJob, type Job } from "./jobs.ts";

const url = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!url || !serviceKey) throw new Error("Supabase environment is incomplete");
const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

const MAX_JOBS_PER_INVOCATION = 20;

function jobError(type: string): Error {
  const error = new Error(type);
  error.name = type;
  return error;
}

// Payload keys are camelCase in the queue, but a job error type must be the lowercase
// snake_case form last_error stores, so the derived name is folded before it is used.
function requiredString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || !value) throw jobError(`missing_${key.toLowerCase()}`);
  return value;
}

// Anything that does not look like a bare error code is reduced to unknown_error before it
// reaches the database, so a driver message or a URL with credentials cannot be persisted.
function errorType(error: unknown): string {
  const raw = error instanceof Error ? error.name
    : error && typeof error === "object" && "message" in error
    ? String((error as { message: unknown }).message).split(":")[0]
    : "";
  const candidate = raw.toLowerCase().trim();
  return /^[a-z][a-z0-9_]{0,63}$/.test(candidate) ? candidate : "unknown_error";
}

// Embedded join objects would repeat another member's row inside this export, and the
// redaction marker is applied to message bodies the moderator already restricted.
function exportRows(rows: Array<Record<string, unknown>> | null = []): Array<Record<string, unknown>> {
  return (rows ?? []).map(({ talent_profiles, conversations, requests, ...row }) => row);
}

async function exportPrivacy(job: Job): Promise<void> {
  const exportId = requiredString(job.payload, "exportId");
  const { data: claimed, error: claimError } = await db.rpc("marketplace_privacy_export_begin", { p_export_id: exportId });
  if (claimError) throw claimError;
  const record = claimed as Record<string, unknown> | null;
  if (!record || record.skipped) return;
  const userId = String(record.user_id);
  const path = String(record.storage_path ?? "");
  if (!userId || !path) throw jobError("invalid_export_row");
  try {
    const [user, profile, portfolio, briefs, requests, messages, reviews, submissions, reports, blocks] = await Promise.all([
      db.from("marketplace_users")
        .select("id,email,locale,role,verification_status,adult_attested_at,invited_at,suspended_at,deletion_requested_at,created_at,updated_at")
        .eq("id", userId).maybeSingle(),
      db.from("talent_profiles").select("*").eq("user_id", userId),
      db.from("portfolio_items").select("*,talent_profiles!inner(user_id)").eq("talent_profiles.user_id", userId),
      db.from("briefs").select("*").eq("owner_id", userId),
      db.from("requests").select("*").or(`sender_id.eq.${userId},recipient_user_id.eq.${userId}`),
      db.from("messages").select("*,conversations!inner(requests!inner(sender_id,recipient_user_id))")
        .or(`sender_id.eq.${userId},requests.sender_id.eq.${userId},requests.recipient_user_id.eq.${userId}`),
      db.from("reviews").select("*").or(`author_id.eq.${userId},subject_user_id.eq.${userId}`),
      db.from("submissions").select("*,requests!inner(sender_id,recipient_user_id)")
        .or(`created_by.eq.${userId},requests.sender_id.eq.${userId},requests.recipient_user_id.eq.${userId}`),
      db.from("moderation_cases").select("*").eq("reporter_id", userId),
      db.from("blocks").select("*").or(`blocker_id.eq.${userId},blocked_id.eq.${userId}`),
    ]);
    for (const result of [user, profile, portfolio, briefs, requests, messages, reviews, submissions, reports, blocks]) {
      if (result.error) throw result.error;
    }
    const document = {
      exportedAt: new Date().toISOString(),
      account: user.data,
      profile: profile.data,
      portfolio: exportRows(portfolio.data),
      briefs: briefs.data,
      requests: requests.data,
      messages: exportRows(messages.data)
        .map((row) => ({ ...row, body: row.redacted_at ? "[Removed by a moderator]" : row.body })),
      reviews: reviews.data,
      submissions: exportRows(submissions.data),
      reports: reports.data,
      blocks: blocks.data,
      exclusions: ["identity documents", "private media bytes", "authentication secrets"],
    };
    const upload = await db.storage.from("exports-private").upload(
      path, new Blob([JSON.stringify(document, null, 2)], { type: "application/json" }),
      { contentType: "application/json", upsert: true },
    );
    if (upload.error) throw upload.error;
  } catch (error) {
    await db.rpc("marketplace_privacy_export_finish", { p_export_id: exportId, p_error_type: errorType(error) });
    throw error;
  }
  const { data: finished, error: finishError } = await db.rpc("marketplace_privacy_export_finish", { p_export_id: exportId });
  if (finishError) throw finishError;
  // The account started deleting while the document was being assembled, so the export is
  // withdrawn rather than left downloadable.
  if ((finished as Record<string, unknown> | null)?.status === "expired") {
    await db.storage.from("exports-private").remove([path]);
  }
}

async function execute(job: Job): Promise<void> {
  if (job.type === "notification") {
    const payload = {
      userId: requiredString(job.payload, "userId"),
      type: requiredString(job.payload, "type"),
      title: requiredString(job.payload, "title"),
      body: requiredString(job.payload, "body"),
      link: requiredString(job.payload, "link"),
    };
    const { error } = await db.rpc("marketplace_worker_notification_insert", {
      p_payload: payload,
      p_dedupe_key: job.dedupe_key ?? `job:${job.id}`,
    });
    if (error) throw error;
    // false means the account is deleting or gone: there is nothing to deliver, and the
    // job is finished rather than retried forever.
    return;
  }
  if (job.type === "storage_delete" || job.type === "retention_delete") {
    if (job.type === "retention_delete") {
      const due = new Date(requiredString(job.payload, "deleteAfter")).getTime();
      if (!Number.isFinite(due)) throw jobError("invalid_delete_after");
      // never delete before the retention deadline; the job is rescheduled instead.
      if (due > Date.now()) throw jobError("not_due");
    }
    const { error } = await db.storage.from(requiredString(job.payload, "bucket")).remove([requiredString(job.payload, "path")]);
    if (error) throw error;
    return;
  }
  if (job.type === "privacy_export") {
    await exportPrivacy(job);
    return;
  }
  if (job.type === "account_finalize") {
    const userId = requiredString(job.payload, "userId");
    const notBefore = job.payload.notBefore;
    // The finalization RPC accepts only notBefore and pins p_route to its own name, so the
    // worker re-projects the queued payload instead of forwarding it verbatim.
    const payload = typeof notBefore === "string" ? { notBefore } : {};
    const { data, error } = await db.rpc("marketplace_account_deletion_finalize", {
      p_actor: userId,
      p_route: "marketplace_account_deletion_finalize",
      p_key: `worker:${job.id}`,
      p_request_hash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      p_payload: payload,
      p_correlation_id: crypto.randomUUID(),
    });
    if (error) throw error;
    const body = ((data as Record<string, unknown> | null)?.body ?? {}) as Record<string, unknown>;
    if (body.skipped || !body.completedAt) return;
    const { error: banError } = await db.auth.admin.updateUserById(userId, {
      email: `deleted-${userId}@invalid.takeok`,
      ban_duration: "876000h",
    });
    // The row is already scrubbed; an auth user that no longer exists cannot sign in either.
    if (banError && !/not found/i.test(banError.message)) throw banError;
    return;
  }
  throw jobError("unsupported_job_type");
}

Deno.serve(async (request) => {
  const search = new URL(request.url).searchParams;
  const path = new URL(request.url).pathname;
  if (path.endsWith("/health") || search.get("action") === "health") {
    return Response.json({ ok: true, service: "takeok-marketplace-worker" }, { headers: { "Cache-Control": "no-store" } });
  }
  if (request.headers.get("Authorization") !== `Bearer ${serviceKey}`) {
    return Response.json({ ok: false, error: { code: "unauthorized" } }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (request.method !== "POST") {
    return Response.json({ ok: false, error: { code: "method_not_allowed" } }, { status: 405, headers: { "Cache-Control": "no-store" } });
  }
  const processed: Array<{ id: number; status: string }> = [];
  for (let index = 0; index < MAX_JOBS_PER_INVOCATION; index += 1) {
    const token = crypto.randomUUID();
    let job: Job | null;
    try {
      job = await claimJobWithToken(db, token);
    } catch {
      return Response.json({ ok: false, error: { code: "claim_failed" } }, { status: 500, headers: { "Cache-Control": "no-store" } });
    }
    if (!job) break;
    try {
      await execute(job);
      await completeJob(db, job.id, token);
      processed.push({ id: job.id, status: "done" });
    } catch (error) {
      try {
        if (error instanceof Error && error.name === "not_due" && job.type === "retention_delete") {
          // Reschedule to the exact deadline; defer_marketplace_job also reverses the claim's
          // attempt charge, so waiting never consumes the job's retries.
          await deferJob(db, job.id, token, new Date(String(job.payload.deleteAfter)).toISOString());
          processed.push({ id: job.id, status: "rescheduled" });
        } else {
          await failJob(db, job.id, token, errorType(error));
          processed.push({ id: job.id, status: "retry" });
        }
      } catch {
        // Losing the lock here means another invocation already recovered the job; that
        // worker owns the outcome, so this one reports the handover and moves on.
        processed.push({ id: job.id, status: "lock_lost" });
      }
    }
  }
  try {
    const { error: expiryError } = await db.rpc("marketplace_expire_privacy_exports");
    if (expiryError) throw expiryError;
  } catch {
    return Response.json({ ok: false, error: { code: "expiry_pass_failed" }, processed },
      { status: 500, headers: { "Cache-Control": "no-store" } });
  }
  return Response.json({ ok: true, processed }, { headers: { "Cache-Control": "no-store" } });
});
