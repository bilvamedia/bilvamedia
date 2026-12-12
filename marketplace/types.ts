export type UserRole = "member" | "moderator" | "admin";
export type VerificationStatus = "pending" | "approved" | "rejected";
export type CollaborationMode = "skill_exchange" | "barter" | "paid";
export type RequestStatus =
  | "sent"
  | "agreement_pending"
  | "active"
  | "submitted"
  | "completed"
  | "declined"
  | "withdrawn"
  | "cancelled"
  | "disputed";

export type SessionUser = {
  id: string;
  email: string;
  role: UserRole;
  verificationStatus: VerificationStatus;
  adultAttestedAt: string | null;
  invitedAt: string | null;
  suspendedAt: string | null;
  sessionsRevokedAt: string | null;
  deletionRequestedAt: string | null;
  deletionCompletedAt: string | null;
};

export type PrivacyExport = {
  id: string;
  status: "pending" | "running" | "ready" | "failed" | "expired";
  expiresAt: string | null;
  errorType: string | null;
  createdAt: string;
  completedAt: string | null;
};

export type ContentTakedown = {
  id: string;
  subjectType: "profile" | "portfolio_item" | "brief" | "message" | "review";
  subjectId: string;
  action: "hide" | "redact" | "restore";
  previousState: Record<string, unknown>;
  reason: string;
  createdBy: string;
  createdAt: string;
  restoredAt: string | null;
  restoredBy: string | null;
};

export type ModeratorMessageAccess = {
  id: string;
  caseId: string;
  requestId: string;
  moderatorId: string;
  scope: "message" | "deliverable";
  reason: string;
  createdBy: string;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
};

export type AdminJob = {
  id: number;
  type: string;
  status: string;
  attempts: number;
  errorType: string | null;
  createdAt: string;
};

export type TalentProfile = {
  id: string;
  userId: string;
  slug: string;
  headline: string;
  bio: string;
  city: string;
  languages: string[];
  collaborationModes: CollaborationMode[];
  availability: string;
  availabilityStatus: "available" | "limited" | "unavailable";
  visibility: "private" | "pending" | "public" | "suspended";
  roles: string[];
  skills: string[];
  /** The storage path behind the still this profile's one-sheet opens with, so a board tile can show the
      member's own key art instead of a slate face. Null when nothing approved qualifies. */
  previewPath?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PortfolioItem = {
  id: string;
  profileId: string;
  kind: "image" | "video" | "link";
  storagePath: string | null;
  externalUrl: string | null;
  title: string;
  description: string;
  rightsDeclaredAt: string;
  moderationStatus: "pending" | "approved" | "rejected" | "hidden";
  moderationReason: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

export type VerificationCase = {
  id: string;
  userId: string;
  status: "pending" | "approved" | "rejected";
  storagePath: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Brief = {
  id: string;
  ownerId: string;
  title: string;
  description: string;
  roleIds: string[];
  skillIds: string[];
  deliverables: string;
  acceptanceCriteria: string;
  deadline: string;
  city: string;
  remote: boolean;
  languages: string[];
  collaborationMode: CollaborationMode;
  reciprocalDeliverable: string | null;
  budgetMin: number | null;
  budgetMax: number | null;
  currency: "INR" | null;
  paymentChannel: string | null;
  usageRights: string;
  attribution: string;
  revisionLimit: number;
  cancellationTerms: string;
  visibility: "invite_only" | "verified";
  status: "draft" | "published" | "closed";
  createdAt: string;
  updatedAt: string;
};

export type MarketplaceRequest = {
  id: string;
  briefId: string;
  senderId: string;
  recipientUserId: string;
  status: RequestStatus;
  disputedFrom: "active" | "submitted" | null;
  cancellationRequestedBy: string | null;
  completionConfirmedBy: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** True when either participant blocks the other, so the composer is closed before a send fails. */
  messagingBlocked?: boolean;
};

export type MarketplaceMessage = {
  id: string;
  conversationId: string;
  senderId: string;
  clientMessageId: string;
  body: string;
  createdAt: string;
};

export type Agreement = {
  id: string;
  requestId: string;
  version: number;
  terms: AgreementTerms;
  status: "draft" | "signed" | "superseded";
  senderSignedAt: string | null;
  recipientSignedAt: string | null;
  createdAt: string;
};

export type SubmissionFile = {
  id: string;
  storagePath: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
};

export type Submission = {
  id: string;
  requestId: string;
  agreementVersion: number;
  version: number;
  note: string;
  files: SubmissionFile[];
  replacesSubmissionId: string | null;
  replacedAt: string | null;
  createdAt: string;
};

export type Review = {
  id: string;
  requestId: string;
  authorId: string;
  subjectUserId: string;
  rating: number;
  comment: string;
  status: "published" | "hidden";
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type PublicReview = {
  id: string;
  authorProfileId: string;
  authorName: string;
  rating: number;
  comment: string;
  version: number;
  createdAt: string;
};

export type ReviewCorrection = {
  id: string;
  reviewId: string;
  requestedBy: string;
  proposedRating: number;
  proposedComment: string;
  status: "pending" | "approved" | "rejected";
  reason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
};

export type ReportSubjectType = "profile" | "portfolio_item" | "brief" | "message" | "request" | "review";

export type ModerationCase = {
  id: string;
  subjectType: ReportSubjectType;
  subjectId: string;
  reporterId: string | null;
  reason: string;
  details: string;
  status: "open" | "reviewing" | "resolved" | "dismissed";
  resolution: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AgreementTerms = {
  deliverables: string[];
  deadlines: string[];
  revisionLimit: number;
  usageRights: string;
  attribution: string;
  cancellationTerms: string;
  skillExchange?: {
    learningObjective: string;
    timeCommitment: string;
    feedbackFormat: string;
    noProductionDeliverable: true;
  };
  barter?: {
    senderDeliverable: string;
    recipientDeliverable: string;
  };
  paid?: {
    amount: number;
    currency: "INR";
    milestones: string[];
    paymentChannel: string;
    settlementIsExternal: true;
  };
};
