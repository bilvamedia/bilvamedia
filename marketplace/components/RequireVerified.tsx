import { useEffect, type ReactNode } from "react";
import { navigate } from "@/lib/router";
import { useAuth } from "@/marketplace/lib/auth";
import { canEnterMarketplace, canUseVerifiedFeatures } from "@/marketplace/lib/access";

export function RequireVerified({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  useEffect(() => {
    if (loading || canUseVerifiedFeatures(user)) return;
    if (!canEnterMarketplace(user) || !user?.invitedAt) navigate("/talent/auth");
    else navigate("/talent/verify");
  }, [loading, user]);
  if (loading || !canUseVerifiedFeatures(user)) return <p className="plate p-[var(--space-4)]">Checking your access…</p>;
  return <>{children}</>;
}
