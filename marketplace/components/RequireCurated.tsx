import { useEffect, type ReactNode } from "react";
import { navigate } from "@/lib/router";
import { useAuth } from "@/marketplace/lib/auth";
import { canEnterMarketplace } from "@/marketplace/lib/access";

export function RequireCurated({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const allowed = canEnterMarketplace(user) && Boolean(user?.invitedAt);
  useEffect(() => {
    if (!loading && !allowed) navigate("/talent/auth");
  }, [loading, allowed]);
  if (loading || !allowed) return <p className="plate p-[var(--space-4)]">Checking your access…</p>;
  return <>{children}</>;
}
