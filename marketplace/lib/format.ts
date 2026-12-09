import type { CollaborationMode, RequestStatus } from "../types";

export const modeLabels: Record<CollaborationMode, string> = {
  skill_exchange: "Skill exchange",
  barter: "Barter",
  paid: "Paid service",
};

export const requestLabels: Record<RequestStatus, string> = {
  sent: "Request sent",
  agreement_pending: "Agreement pending",
  active: "Active",
  submitted: "Work submitted",
  completed: "Completed",
  declined: "Declined",
  withdrawn: "Withdrawn",
  cancelled: "Cancelled",
  disputed: "Disputed",
};

export function formatInr(value: number): string {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(value);
}
