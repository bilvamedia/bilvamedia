import { z } from "npm:zod@3.25.76";
import { MarketplaceError } from "../../../marketplace/domain/errors.ts";
import {
  toAdminJob, toContentTakedown, toMarketplaceRequest, toMessageGrant, toModerationCase,
  toPortfolioItem, toReviewCorrection, toSessionUser, toVerificationCase,
} from "../../../marketplace/domain/mappers.ts";
import { getActor, requireModerator } from "./_shared/auth.ts";
import { serviceDb } from "./_shared/db.ts";
import { json, queryParams, readJson } from "./_shared/http.ts";
import { transactionalMutation } from "./_shared/mutations.ts";
import { enforceRateLimit } from "./_shared/rate-limit.ts";

type Row = Record<string, unknown>;

// Every admin action resolves its actor through getActor() alone: the session JWT is
// the only source of the actor identity, and the atomic RPCs receive it as p_actor.
// Bodies carry the record being acted on, never who is acting on it, and the SQL
// payload validators reject any additional key outright.
const queueConfig = {
  verification: { table: "verification_cases", mapper: toVerificationCase },
  portfolio: { table: "portfolio_items", mapper: toPortfolioItem },
  reports: { table: "moderation_cases", mapper: toModerationCase },
  disputes: { table: "requests", mapper: toMarketplaceRequest },
  corrections: { table: "review_corrections", mapper: toReviewCorrection },
  jobs: { table: "jobs", mapper: toAdminJob },
} as const;

type QueueName = keyof typeof queueConfig;

export async function queueList(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireModerator(actor);
  const name = queryParams(request, ["action", "queue"]).get("queue") ?? "";
  if (!Object.hasOwn(queueConfig, name)) throw new MarketplaceError(422, "unknown_queue", "Unknown moderation queue");
  const config = queueConfig[name as QueueName];
  // The jobs rows carry notification payloads — recipient id, title, body, link — and no moderation
  // task needs them, so the console hides the tab from a moderator (marketplace/pages/Admin.tsx:129)
  // and both job mutations refuse one (admin.ts:120, :127). The read has to match, otherwise the UI is
  // the only thing standing between a moderator role and every queued member message.
  if (name === "jobs" && actor.role !== "admin") {
    throw new MarketplaceError(403, "forbidden", "Administrator access is required");
  }
  const statusColumn = config.table === "portfolio_items" ? "moderation_status" : "status";
  // Each queue shows the states a moderator can still act on, and nothing else:
  // decided rows leave the working list instead of piling up behind it.
  let query = serviceDb().from(config.table).select("*");
  query = name === "verification" ? query.in(statusColumn, ["pending", "rejected"])
    : name === "reports" ? query.in(statusColumn, ["open", "reviewing"])
    : name === "jobs" ? query.in(statusColumn, ["pending", "failed"])
    : query.eq(statusColumn, name === "disputes" ? "disputed" : "pending");
  const { data, error } = await query.order("created_at").limit(100);
  if (error) throw new MarketplaceError(500, "database_error", "The moderation queue could not be loaded");
  return json({ ok: true, items: ((data ?? []) as Row[]).map((row) => config.mapper(row)) }, 200, request);
}

const mutationMappers: Record<string, (row: Row) => unknown> = {
  verification: toVerificationCase, item: toPortfolioItem, report: toModerationCase,
  request: toMarketplaceRequest, correction: toReviewCorrection, takedown: toContentTakedown,
  grant: toMessageGrant, job: toAdminJob, user: toSessionUser,
};

async function mutate(
  request: Request,
  rpcName: Parameters<typeof transactionalMutation>[2],
  action: string,
  schema: z.ZodTypeAny,
  field: keyof typeof mutationMappers,
  adminOnly = false,
) {
  const actor = await getActor(request);
  requireModerator(actor);
  if (adminOnly && actor.role !== "admin") throw new MarketplaceError(403, "forbidden", "Administrator access is required");
  const input = await readJson(request, schema);
  await enforceRateLimit(request, actor.id, action, 20);
  const result = await transactionalMutation(request, actor.id, rpcName, input);
  const row = (result.body as Record<string, unknown>)[field] as Row;
  return json({ ok: true, [field]: mutationMappers[field]!(row) }, result.status, request);
}

export const verificationDecide = (request: Request) => mutate(request, "marketplace_verification_decide", "admin.verification.decide",
  z.object({ caseId: z.string().uuid(), decision: z.enum(["approved", "rejected"]), reason: z.string().trim().max(1000) })
    .refine((value) => value.decision === "approved" || value.reason.length >= 3, "A rejection needs a reason"), "verification");

export const verificationReset = (request: Request) => mutate(request, "marketplace_verification_reset", "admin.verification.reset",
  z.object({ caseId: z.string().uuid(), reason: z.string().trim().min(3).max(1000) }), "verification");

export const portfolioDecide = (request: Request) => mutate(request, "marketplace_portfolio_decide", "admin.portfolio.decide",
  z.object({ itemId: z.string().uuid(), decision: z.enum(["approved", "rejected"]), reason: z.string().trim().max(1000) })
    .refine((value) => value.decision === "approved" || value.reason.length >= 3, "A rejection needs a reason"), "item");

export const reportResolve = (request: Request) => mutate(request, "marketplace_report_resolve", "admin.report.resolve",
  z.object({ caseId: z.string().uuid(), status: z.enum(["resolved", "dismissed"]), resolution: z.string().trim().min(3).max(2000) }), "report");

export const disputeResolve = (request: Request) => mutate(request, "marketplace_admin_dispute_resolve", "admin.dispute.resolve",
  z.object({
    requestId: z.string().uuid(), outcome: z.enum(["cancel", "resume"]),
    resolution: z.string().trim().min(3).max(2000), expectedVersion: z.number().int().positive(),
  }), "request");

export const reviewCorrectionDecide = (request: Request) => mutate(request, "marketplace_review_correction_decide", "admin.correction.decide",
  z.object({ correctionId: z.string().uuid(), decision: z.enum(["approved", "rejected"]), reason: z.string().trim().min(3).max(1000) }), "correction");

export const contentTakedown = (request: Request) => mutate(request, "marketplace_content_takedown", "admin.content.takedown",
  z.object({
    subjectType: z.enum(["profile", "portfolio_item", "brief", "message", "review"]), subjectId: z.string().uuid(),
    action: z.enum(["hide", "redact", "restore"]), reason: z.string().trim().min(3).max(2000),
  }).refine((value) => value.action !== "redact" || value.subjectType === "message", "Only messages are redacted"), "takedown");

export const messageGrant = (request: Request) => mutate(request, "marketplace_message_grant", "admin.message.grant",
  z.object({
    caseId: z.string().uuid(), moderatorId: z.string().uuid(), scope: z.enum(["message", "deliverable"]),
    reason: z.string().trim().min(3).max(2000), expiresInMinutes: z.number().int().min(5).max(1440),
  }), "grant", true);

export const messageGrantRevoke = (request: Request) => mutate(request, "marketplace_message_grant_revoke", "admin.message.grantRevoke",
  z.object({ grantId: z.string().uuid(), reason: z.string().trim().min(3).max(2000) }), "grant", true);

// The notification body limit matches the notifications table check (1..500) so an
// accepted request can never become a job the worker is unable to deliver.
export const jobEnqueue = (request: Request) => mutate(request, "marketplace_admin_notification_create", "admin.job.enqueue",
  z.object({
    userId: z.string().uuid(), type: z.string().trim().regex(/^[a-z][a-z0-9_]{0,79}$/).max(80),
    title: z.string().trim().min(1).max(160), body: z.string().trim().min(1).max(500),
    link: z.string().regex(/^\/talent(\/[a-zA-Z0-9_-]+)*(\?[a-zA-Z0-9_=&.-]+)?$/).max(500),
  }), "job", true);

export const jobRequeue = (request: Request) => mutate(request, "marketplace_admin_job_requeue", "admin.job.requeue",
  z.object({ jobId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }), "job", true);

export async function userSuspend(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireModerator(actor);
  if (actor.role !== "admin") throw new MarketplaceError(403, "forbidden", "Administrator access is required");
  const input = await readJson(request, z.object({ userId: z.string().uuid(), reason: z.string().trim().min(3).max(1000) }));
  await enforceRateLimit(request, actor.id, "admin.user.suspend", 20);
  const result = await transactionalMutation(request, actor.id, "marketplace_user_suspend", input);
  return json({ ok: true, user: toSessionUser(result.body.user as Row) }, result.status, request);
}

// The one admin read that is not a queue: the aggregate lives in SQL (0014_marketplace_stats.sql)
// because the underlying tables are closed to anon/authenticated by RLS, so a browser-side roll-up is
// impossible, and one round trip keeps the sections arithmetically consistent with each other.
export async function statsRead(request: Request): Promise<Response> {
  const actor = await getActor(request);
  requireModerator(actor);
  await enforceRateLimit(request, actor.id, "admin.stats", 30);
  const { data, error } = await serviceDb().rpc("marketplace_stats", { p_actor: actor.id });
  if (error) {
    if (error.message.startsWith("forbidden:")) throw new MarketplaceError(403, "forbidden", "Moderator access is required");
    throw new MarketplaceError(500, "database_error", "The marketplace statistics could not be loaded");
  }
  return json({ ok: true, ...(data as Row) }, 200, request);
}
