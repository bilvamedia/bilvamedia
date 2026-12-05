import { MarketplaceError } from "./errors.ts";
import type { MarketplaceRequest, SessionUser } from "../types.ts";

export type RequestAction =
  | "accept"
  | "decline"
  | "withdraw"
  | "cancel"
  | "confirm_cancel"
  | "open_dispute"
  | "resolve_cancel"
  | "resume";

export function transitionRequest(
  request: MarketplaceRequest,
  actor: SessionUser,
  action: RequestAction,
  now = new Date(),
  expectedVersion = request.version,
  reason?: string,
): MarketplaceRequest {
  if (request.version !== expectedVersion) {
    throw new MarketplaceError(409, "version_conflict", "The request changed before this action was applied");
  }

  const isSender = actor.id === request.senderId;
  const isRecipient = actor.id === request.recipientUserId;
  const isModerator = actor.role === "moderator" || actor.role === "admin";
  const forbidden = (): never => { throw new MarketplaceError(403, "forbidden", "This action is not available to your account"); };
  const conflict = (): never => { throw new MarketplaceError(409, "invalid_transition", `Cannot ${action} from ${request.status}`); };
  let status = request.status;
  let disputedFrom = request.disputedFrom;

  if (action === "accept") {
    if (!isRecipient) forbidden();
    if (status !== "sent") conflict();
    status = "agreement_pending";
  } else if (action === "decline") {
    if (!isRecipient) forbidden();
    if (status !== "sent") conflict();
    status = "declined";
  } else if (action === "withdraw") {
    if (!isSender) forbidden();
    if (status !== "sent") conflict();
    status = "withdrawn";
  } else if (action === "cancel") {
    if (!isSender && !isRecipient) forbidden();
    if (status === "agreement_pending") status = "cancelled";
    else if (status === "active" && request.cancellationRequestedBy == null) request = { ...request, cancellationRequestedBy: actor.id };
    else conflict();
  } else if (action === "confirm_cancel") {
    if (!isSender && !isRecipient) forbidden();
    if (status !== "active" || !request.cancellationRequestedBy || request.cancellationRequestedBy === actor.id) conflict();
    status = "cancelled";
    request = { ...request, cancellationRequestedBy: null };
  } else if (action === "open_dispute") {
    if (!isSender && !isRecipient) forbidden();
    if (status === "active" || status === "submitted") {
      disputedFrom = status;
      status = "disputed";
    } else conflict();
  } else if (action === "resolve_cancel") {
    if (!isModerator) forbidden();
    if (!reason?.trim()) throw new MarketplaceError(422, "invalid_submission", "A cancellation reason is required");
    if (status !== "disputed") conflict();
    status = "cancelled";
    disputedFrom = null;
  } else if (action === "resume") {
    if (!isModerator) forbidden();
    if (!reason?.trim()) throw new MarketplaceError(422, "invalid_submission", "A resume reason is required");
    if (status !== "disputed") conflict();
    const previousStatus = request.disputedFrom;
    if (!previousStatus) throw new MarketplaceError(409, "invalid_transition", `Cannot ${action} from ${request.status}`);
    status = previousStatus;
    disputedFrom = null;
  }

  return { ...request, status, disputedFrom, version: request.version + 1, updatedAt: now.toISOString() };
}
