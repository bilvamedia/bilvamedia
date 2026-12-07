import { z } from "zod";
import type { CollaborationMode } from "./types.ts";

const nonEmpty = (max: number) => z.string().trim().min(1).max(max);
const languages = z.array(nonEmpty(60)).min(1).max(10);
const budget = z.number().finite().nonnegative().max(9_999_999_999.99)
  .refine((value) => /^\d+(?:\.\d{1,2})?$/.test(String(value)), "Budgets can have at most two decimal places");

export const profileInputSchema = z.object({
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
  headline: nonEmpty(120),
  bio: nonEmpty(2000),
  city: nonEmpty(100),
  languages,
  collaborationModes: z.array(z.enum(["skill_exchange", "barter", "paid"])).min(1).max(3),
  availability: nonEmpty(500),
  availabilityStatus: z.enum(["available", "limited", "unavailable"]),
  roleIds: z.array(nonEmpty(80)).min(1).max(8),
  skillIds: z.array(nonEmpty(80)).min(1).max(30),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.collaborationModes).size !== value.collaborationModes.length) {
    ctx.addIssue({ code: "custom", path: ["collaborationModes"], message: "Collaboration modes must be unique" });
  }
  if (new Set(value.roleIds).size !== value.roleIds.length) {
    ctx.addIssue({ code: "custom", path: ["roleIds"], message: "Role IDs must be unique" });
  }
  if (new Set(value.skillIds).size !== value.skillIds.length) {
    ctx.addIssue({ code: "custom", path: ["skillIds"], message: "Skill IDs must be unique" });
  }
});

export const briefInputSchema = z.object({
  title: nonEmpty(140),
  description: nonEmpty(3000),
  roleIds: z.array(nonEmpty(80)).min(1).max(8),
  skillIds: z.array(nonEmpty(80)).min(1).max(30),
  deliverables: nonEmpty(2000),
  acceptanceCriteria: nonEmpty(2000),
  deadline: z.string().date().refine((value) => value >= new Date().toISOString().slice(0, 10), "Deadline cannot be in the past"),
  city: nonEmpty(100),
  remote: z.boolean(),
  languages,
  collaborationMode: z.enum(["skill_exchange", "barter", "paid"]),
  reciprocalDeliverable: nonEmpty(1000).nullable(),
  budgetMin: budget.nullable(),
  budgetMax: budget.nullable(),
  currency: z.literal("INR").nullable(),
  paymentChannel: nonEmpty(120).nullable(),
  usageRights: nonEmpty(1000),
  attribution: nonEmpty(500),
  revisionLimit: z.number().int().min(0).max(20),
  cancellationTerms: nonEmpty(1000),
  visibility: z.enum(["invite_only", "verified"]),
}).strict().superRefine((value, ctx) => {
  for (const key of ["roleIds", "skillIds", "languages"] as const) {
    if (new Set(value[key]).size !== value[key].length) {
      ctx.addIssue({ code: "custom", path: [key], message: "Values must be unique" });
    }
  }
  const hasBudget = value.budgetMin !== null || value.budgetMax !== null;
  if (value.collaborationMode === "barter") {
    if (!value.reciprocalDeliverable) {
      ctx.addIssue({ code: "custom", path: ["reciprocalDeliverable"], message: "Barter requires a reciprocal deliverable" });
    }
    if (hasBudget || value.currency !== null || value.paymentChannel !== null) {
      ctx.addIssue({ code: "custom", path: ["paymentChannel"], message: "Barter forbids budgets and payment channels" });
    }
  } else if (value.collaborationMode === "skill_exchange") {
    if (value.reciprocalDeliverable !== null || hasBudget || value.currency !== null || value.paymentChannel !== null) {
      ctx.addIssue({ code: "custom", message: "Skill exchange forbids production and commercial terms" });
    }
  } else {
    if (value.reciprocalDeliverable !== null) {
      ctx.addIssue({ code: "custom", path: ["reciprocalDeliverable"], message: "Paid work cannot include a reciprocal deliverable" });
    }
    if (!value.paymentChannel) {
      ctx.addIssue({ code: "custom", path: ["paymentChannel"], message: "Paid work requires an external payment channel" });
    }
    if ((value.budgetMin === null) !== (value.budgetMax === null)) {
      ctx.addIssue({ code: "custom", path: ["budgetMax"], message: "Provide both budget values or leave both empty" });
    }
    if (value.budgetMin !== null || value.budgetMax !== null) {
      if (value.currency !== "INR") {
        ctx.addIssue({ code: "custom", path: ["currency"], message: "Budgets must use INR" });
      }
      if (value.budgetMin !== null && value.budgetMax !== null && value.budgetMin > value.budgetMax) {
        ctx.addIssue({ code: "custom", path: ["budgetMax"], message: "Maximum budget cannot be below minimum budget" });
      }
    } else if (value.currency !== null) {
      ctx.addIssue({ code: "custom", path: ["currency"], message: "Currency requires a budget" });
    }
  }
});

const unicodeText = (max: number) => z.string().trim().min(1).refine((value) => [...value].length <= max && !value.includes("\0"), "Text exceeds the allowed length or contains NUL");
const futureInstant = z.string().datetime({ offset: true })
  .refine((value) => { const ms = Date.parse(value); return !Number.isNaN(ms) && ms > Date.now(); }, "Deadlines must be real future instants");
const paidAmount = z.number().finite().positive().max(9_999_999_999.99)
  .refine((value) => /^\d+(?:\.\d{1,2})?$/.test(String(value)), "Amounts can have at most two decimal places");

export const messageInputSchema = z.object({ body: unicodeText(4000) }).strict();
export const requestCreateInputSchema = z.object({ briefId: z.string().uuid(), recipientUserId: z.string().uuid() }).strict();
export const messageSendInputSchema = z.object({
  requestId: z.string().uuid(), body: unicodeText(4000), clientMessageId: z.string().uuid(),
}).strict();
const participantActions = z.enum(["accept", "decline", "withdraw", "cancel", "confirm_cancel", "open_dispute"]);
const moderatorActions = z.enum(["resolve_cancel", "resume"]);
export const requestTransitionInputSchema = z.discriminatedUnion("action", [
  z.object({ requestId: z.string().uuid(), action: participantActions, expectedVersion: z.number().int().min(1).max(2_147_483_647) }).strict(),
  z.object({ requestId: z.string().uuid(), action: moderatorActions, expectedVersion: z.number().int().min(1).max(2_147_483_647), reason: unicodeText(1000).refine((value) => [...value].length >= 3, "Reason is too short") }).strict(),
]);

const uniqueTextList = (max: number) => z.array(unicodeText(max)).max(20).refine(
  (values) => new Set(values).size === values.length, "Values must be unique");

export const agreementTermsSchema = z.object({
  deliverables: uniqueTextList(1000),
  deadlines: z.array(futureInstant).min(1).max(20).refine(
    (values) => new Set(values.map((value) => Date.parse(value))).size === values.length,
    "Deadlines must be unique instants"),
  revisionLimit: z.number().int().min(0).max(20),
  usageRights: unicodeText(1000),
  attribution: unicodeText(500),
  cancellationTerms: unicodeText(1000),
  skillExchange: z.object({
    learningObjective: unicodeText(1000),
    timeCommitment: unicodeText(300),
    feedbackFormat: unicodeText(1000),
    noProductionDeliverable: z.literal(true),
  }).strict().optional(),
  barter: z.object({
    senderDeliverable: unicodeText(1000),
    recipientDeliverable: unicodeText(1000),
  }).strict().optional(),
  paid: z.object({
    amount: paidAmount,
    currency: z.literal("INR"),
    milestones: z.array(unicodeText(500)).min(1).max(20).refine(
      (values) => new Set(values).size === values.length, "Milestones must be unique"),
    paymentChannel: unicodeText(120),
    settlementIsExternal: z.literal(true),
  }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  const selected = ["skillExchange", "barter", "paid"].filter((key) => value[key as "skillExchange" | "barter" | "paid"] !== undefined);
  if (selected.length !== 1) {
    ctx.addIssue({ code: "custom", message: "Select exactly one collaboration mode" });
  }
  if (value.skillExchange) {
    if (value.deliverables.length !== 0) {
      ctx.addIssue({ code: "custom", path: ["deliverables"], message: "Skill exchange has no production deliverable" });
    }
  } else if (value.deliverables.length === 0) {
    ctx.addIssue({ code: "custom", path: ["deliverables"], message: "Barter and paid work require deliverables" });
  }
});

export function agreementTermsForMode(mode: CollaborationMode) {
  return agreementTermsSchema.superRefine((value, ctx) => {
    if (value[modeToTermsKey(mode)] === undefined) {
      ctx.addIssue({ code: "custom", path: [modeToTermsKey(mode)], message: "Terms must match the brief's collaboration mode" });
    }
  });
}

function modeToTermsKey(mode: CollaborationMode): "skillExchange" | "barter" | "paid" {
  return mode === "skill_exchange" ? "skillExchange" : mode;
}

const safeStoragePathSchema = z.string().min(1).max(300).refine((value) => {
  if (value.includes("\\") || value.includes("\u0000")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}, "Storage path is unsafe");

export const submissionFileSchema = z.object({
  storagePath: safeStoragePathSchema,
  filename: z.string().trim().min(1).refine(
    (value) => [...value].length <= 180 && !/[\\/:\u0000-\u001f\u007f]/.test(value) && value !== "." && value !== "..",
    "Filename is unsafe or too long"),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "video/mp4", "video/webm", "application/pdf"]),
  sizeBytes: z.number().int().min(1).max(104_857_600),
}).strict();

const submissionFilesSchema = z.array(submissionFileSchema).max(20).refine(
  (files) => new Set(files.map((file) => file.storagePath)).size === files.length,
  "Storage paths must be unique");

export const submissionCreateInputSchema = z.object({
  requestId: z.string().uuid(), notes: unicodeText(4000), files: submissionFilesSchema,
}).strict();

export const submissionReplaceInputSchema = z.object({
  requestId: z.string().uuid(), submissionId: z.string().uuid(),
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  notes: unicodeText(4000), files: submissionFilesSchema,
}).strict();

export const requestCompleteInputSchema = z.object({
  requestId: z.string().uuid(),
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
}).strict();

const reportReasonSchema = z.enum(["misrepresentation", "unsafe_content", "harassment", "payment_scam", "rights_violation", "other"]);

export const reviewCreateInputSchema = z.object({
  requestId: z.string().uuid(),
  rating: z.number().int().min(1).max(5),
  comment: unicodeText(2000),
}).strict();

export const reviewCorrectionInputSchema = z.object({
  reviewId: z.string().uuid(),
  rating: z.number().int().min(1).max(5),
  comment: unicodeText(2000),
}).strict();

export const reportCreateInputSchema = z.object({
  subjectType: z.enum(["profile", "portfolio_item", "brief", "message", "request", "review"]),
  subjectId: z.string().uuid(),
  reason: reportReasonSchema,
  details: z.string().refine((value) => value.trim().length <= 4000 && !value.includes("\0"), "Details are too long or contain NUL"),
}).strict();

export const blockWriteInputSchema = z.object({
  blockedUserId: z.string().uuid(),
  action: z.enum(["create", "remove"]),
}).strict();

// The deletion confirmation has to be the account email byte for byte, so this only
// checks the shape and the RPC performs the comparison against the stored address.
export const privacyDeletionInputSchema = z.object({ confirmation: z.string().email().max(320) }).strict();
