import type { SessionUser } from "../types";

export function canEnterMarketplace(user: SessionUser | null): boolean {
  return Boolean(user?.adultAttestedAt && !user.suspendedAt && !user.deletionRequestedAt && !user.deletionCompletedAt);
}

export function canUseVerifiedFeatures(user: SessionUser | null): boolean {
  return Boolean(canEnterMarketplace(user) && user?.invitedAt && user.verificationStatus === "approved");
}
