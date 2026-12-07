import type {
  AdminJob, Agreement, AgreementTerms, Brief, ContentTakedown, CollaborationMode, MarketplaceMessage,
  MarketplaceRequest, ModerationCase, ModeratorMessageAccess, PrivacyExport, Review, ReviewCorrection,
  SessionUser, Submission, SubmissionFile, TalentProfile,
} from "../types.ts";

type Row = Record<string, unknown>;
const str = (row: Row, key: string): string => String(row[key] ?? "");
const nullable = (row: Row, key: string): string | null => row[key] === null || row[key] === undefined ? null : String(row[key]);
const strings = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];

export function toSessionUser(row: Row): SessionUser {
  return {
    id: str(row, "id"), email: str(row, "email"), role: str(row, "role") as SessionUser["role"],
    verificationStatus: str(row, "verification_status") as SessionUser["verificationStatus"],
    adultAttestedAt: nullable(row, "adult_attested_at"), invitedAt: nullable(row, "invited_at"),
    suspendedAt: nullable(row, "suspended_at"), sessionsRevokedAt: nullable(row, "sessions_revoked_at"),
    deletionRequestedAt: nullable(row, "deletion_requested_at"), deletionCompletedAt: nullable(row, "deletion_completed_at"),
  };
}

export function toPrivacyExport(row: Row): PrivacyExport {
  return {
    id: str(row, "id"), status: str(row, "status") as PrivacyExport["status"],
    expiresAt: nullable(row, "expires_at"), errorType: nullable(row, "error_type"),
    createdAt: str(row, "created_at"), completedAt: nullable(row, "completed_at"),
  };
}

export function toContentTakedown(row: Row): ContentTakedown {
  return {
    id: str(row, "id"), subjectType: str(row, "subject_type") as ContentTakedown["subjectType"],
    subjectId: str(row, "subject_id"), action: str(row, "action") as ContentTakedown["action"],
    previousState: (row.previous_state ?? {}) as Record<string, unknown>, reason: str(row, "reason"),
    createdBy: str(row, "created_by"), createdAt: str(row, "created_at"),
    restoredAt: nullable(row, "restored_at"), restoredBy: nullable(row, "restored_by"),
  };
}

export function toMessageGrant(row: Row): ModeratorMessageAccess {
  return {
    id: str(row, "id"), caseId: str(row, "case_id"), requestId: str(row, "request_id"), moderatorId: str(row, "moderator_id"),
    scope: str(row, "scope") as ModeratorMessageAccess["scope"],
    reason: str(row, "reason"), createdBy: str(row, "created_by"), expiresAt: str(row, "expires_at"),
    revokedAt: nullable(row, "revoked_at"), createdAt: str(row, "created_at"),
  };
}

export function toAdminJob(row: Row): AdminJob {
  const id = Number(row.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("invalid_job_id");
  return { id, type: str(row, "type"), status: str(row, "status"),
    attempts: Number(row.attempts ?? 0), errorType: nullable(row, "last_error"), createdAt: str(row, "created_at") };
}

export function toTalentProfile(row: Row): TalentProfile {
  return {
    id: str(row, "id"), userId: str(row, "user_id"), slug: str(row, "slug"),
    headline: str(row, "headline"), bio: str(row, "bio"), city: str(row, "city"),
    languages: strings(row.languages),
    collaborationModes: strings(row.collaboration_modes) as CollaborationMode[],
    availability: str(row, "availability"),
    availabilityStatus: str(row, "availability_status") as TalentProfile["availabilityStatus"],
    visibility: str(row, "visibility") as TalentProfile["visibility"],
    roles: strings(row.roles), skills: strings(row.skills),
    createdAt: str(row, "created_at"), updatedAt: str(row, "updated_at"),
  };
}

export function toBrief(row: Row): Brief {
  return {
    id: str(row, "id"), ownerId: str(row, "owner_id"), title: str(row, "title"),
    description: str(row, "description"), roleIds: strings(row.role_ids), skillIds: strings(row.skill_ids),
    deliverables: str(row, "deliverables"), acceptanceCriteria: str(row, "acceptance_criteria"),
    deadline: str(row, "deadline"), city: str(row, "city"), remote: row.remote === true,
    languages: strings(row.languages), collaborationMode: str(row, "collaboration_mode") as CollaborationMode,
    reciprocalDeliverable: nullable(row, "reciprocal_deliverable"),
    budgetMin: row.budget_min === null || row.budget_min === undefined ? null : Number(row.budget_min),
    budgetMax: row.budget_max === null || row.budget_max === undefined ? null : Number(row.budget_max),
    currency: row.currency === null || row.currency === undefined ? null : "INR",
    paymentChannel: nullable(row, "payment_channel"), usageRights: str(row, "usage_rights"),
    attribution: str(row, "attribution"), revisionLimit: Number(row.revision_limit ?? 0),
    cancellationTerms: str(row, "cancellation_terms"),
    visibility: str(row, "visibility") as Brief["visibility"], status: str(row, "status") as Brief["status"],
    createdAt: str(row, "created_at"), updatedAt: str(row, "updated_at"),
  };
}

export function toPortfolioItem(row: Row) {
  return {
    id: str(row, "id"), profileId: str(row, "profile_id"), kind: str(row, "kind") as "image" | "video" | "link",
    storagePath: nullable(row, "storage_path"), externalUrl: nullable(row, "external_url"),
    title: str(row, "title"), description: str(row, "description"), rightsDeclaredAt: str(row, "rights_declared_at"),
    moderationStatus: str(row, "moderation_status") as "pending" | "approved" | "rejected" | "hidden",
    moderationReason: nullable(row, "moderation_reason"),
    sortOrder: Number(row.sort_order ?? 0), createdAt: str(row, "created_at"), updatedAt: str(row, "updated_at"),
  };
}

export function toVerificationCase(row: Row) {
  return {
    id: str(row, "id"), userId: str(row, "user_id"), status: str(row, "status") as "pending" | "approved" | "rejected",
    storagePath: nullable(row, "storage_path"), reviewedBy: nullable(row, "reviewed_by"), reviewedAt: nullable(row, "reviewed_at"),
    rejectionReason: nullable(row, "rejection_reason"), createdAt: str(row, "created_at"), updatedAt: str(row, "updated_at"),
  };
}

export function toMarketplaceRequest(row: Row): MarketplaceRequest {
  return {
    id: str(row, "id"), briefId: str(row, "brief_id"), senderId: str(row, "sender_id"),
    recipientUserId: str(row, "recipient_user_id"), status: str(row, "status") as MarketplaceRequest["status"],
    disputedFrom: nullable(row, "disputed_from") as MarketplaceRequest["disputedFrom"],
    cancellationRequestedBy: nullable(row, "cancellation_requested_by"), completionConfirmedBy: nullable(row, "completion_confirmed_by"),
    version: Number(row.version ?? 1), createdAt: str(row, "created_at"), updatedAt: str(row, "updated_at"),
  };
}

export function toMarketplaceMessage(row: Row): MarketplaceMessage {
  return {
    id: str(row, "id"), conversationId: str(row, "conversation_id"), senderId: str(row, "sender_id"),
    clientMessageId: str(row, "client_message_id"),
    body: row.redacted_at ? "[Removed by a moderator]" : str(row, "body"), createdAt: str(row, "created_at"),
  };
}

export function toAgreement(row: Row): Agreement {
  return {
    id: str(row, "id"), requestId: str(row, "request_id"), version: Number(row.version ?? 1),
    terms: row.terms as AgreementTerms, status: str(row, "status") as Agreement["status"],
    senderSignedAt: nullable(row, "sender_signed_at"), recipientSignedAt: nullable(row, "recipient_signed_at"),
    createdAt: str(row, "created_at"),
  };
}

export function toSubmissionFile(row: Row): SubmissionFile {
  return { id: str(row, "id"), storagePath: str(row, "storage_path"), filename: str(row, "filename"),
    mimeType: str(row, "mime_type"), sizeBytes: Number(row.size_bytes ?? 0) };
}

export function toSubmission(row: Row, files: SubmissionFile[]): Submission {
  return {
    id: str(row, "id"), requestId: str(row, "request_id"), agreementVersion: Number(row.agreement_version),
    version: Number(row.version ?? 1), note: str(row, "note"), files, replacesSubmissionId: nullable(row, "replaces_submission_id"),
    replacedAt: nullable(row, "replaced_at"), createdAt: str(row, "created_at"),
  };
}

export function toReview(row: Row): Review {
  return {
    id: str(row, "id"), requestId: str(row, "request_id"), authorId: str(row, "author_id"),
    subjectUserId: str(row, "subject_user_id"), rating: Number(row.rating), comment: str(row, "comment"),
    status: str(row, "status") as Review["status"], version: Number(row.version ?? 1),
    createdAt: str(row, "created_at"), updatedAt: str(row, "updated_at"),
  };
}

export function toReviewCorrection(row: Row): ReviewCorrection {
  return {
    id: str(row, "id"), reviewId: str(row, "review_id"), requestedBy: str(row, "requested_by"),
    proposedRating: Number(row.proposed_rating), proposedComment: str(row, "proposed_comment"),
    status: str(row, "status") as ReviewCorrection["status"], reason: nullable(row, "reason"),
    reviewedBy: nullable(row, "reviewed_by"), reviewedAt: nullable(row, "reviewed_at"), createdAt: str(row, "created_at"),
  };
}

export function toModerationCase(row: Row): ModerationCase {
  return {
    id: str(row, "id"), subjectType: str(row, "subject_type") as ModerationCase["subjectType"],
    subjectId: str(row, "subject_id"), reporterId: nullable(row, "reporter_id"), reason: str(row, "reason"),
    details: str(row, "details"), status: str(row, "status") as ModerationCase["status"],
    resolution: nullable(row, "resolution"), reviewedBy: nullable(row, "reviewed_by"),
    reviewedAt: nullable(row, "reviewed_at"), createdAt: str(row, "created_at"), updatedAt: str(row, "updated_at"),
  };
}
