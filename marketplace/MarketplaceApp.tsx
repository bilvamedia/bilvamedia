import { useEffect, type ReactNode } from "react";
import type { Route } from "@/lib/router";
import { navigate } from "@/lib/router";
import { marketplaceConfig } from "@/marketplace/config";
import { AuthProvider, useAuth } from "@/marketplace/lib/auth";
import { MarketplaceShell } from "@/marketplace/components/MarketplaceShell";
import { RequireCurated } from "@/marketplace/components/RequireCurated";
import { RequireVerified } from "@/marketplace/components/RequireVerified";
import Admin from "@/marketplace/pages/Admin";
import Auth from "@/marketplace/pages/Auth";
import BriefDetail from "@/marketplace/pages/BriefDetail";
import Briefs from "@/marketplace/pages/Briefs";
import Discovery from "@/marketplace/pages/Discovery";
import Landing from "@/marketplace/pages/Landing";
import { PrivacyCenter } from "@/marketplace/components/PrivacyCenter";
import Profile from "@/marketplace/pages/Profile";
import ProfileEditor from "@/marketplace/pages/ProfileEditor";
import Requests from "@/marketplace/pages/Requests";
import Verification from "@/marketplace/pages/Verification";

function RequireSignedIn({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  useEffect(() => {
    if (!loading && !user) navigate("/talent/auth");
  }, [loading, user]);
  if (loading || !user) return <p className="plate p-[var(--space-4)]">Checking your session…</p>;
  return <>{children}</>;
}

function MarketplaceRoutes({ route }: { route: Route }) {
  const briefId = route.path.startsWith("/talent/briefs/") && route.path !== "/talent/briefs/new"
    ? decodeURIComponent(route.path.slice("/talent/briefs/".length))
    : null;
  const profileId = route.path.startsWith("/talent/profile/")
    ? decodeURIComponent(route.path.slice("/talent/profile/".length))
    : null;

  if (route.path === "/talent") return <Landing />;
  if (route.path === "/talent/auth") return <Auth />;
  if (route.path === "/talent/privacy") return <RequireSignedIn><PrivacyCenter /></RequireSignedIn>;
  if (route.path === "/talent/profile/edit") return <RequireCurated><ProfileEditor /></RequireCurated>;
  if (route.path === "/talent/verify") return <RequireCurated><Verification /></RequireCurated>;
  if (route.path === "/talent/discover") return <RequireVerified><Discovery /></RequireVerified>;
  if (route.path === "/talent/briefs/new") return <RequireVerified><Briefs compose /></RequireVerified>;
  if (briefId) return <RequireVerified><BriefDetail briefId={briefId} /></RequireVerified>;
  if (profileId) return <RequireVerified><Profile id={profileId} /></RequireVerified>;
  if (route.path === "/talent/briefs" || route.path.startsWith("/talent/briefs/")) return <RequireVerified><Briefs /></RequireVerified>;
  if (route.path === "/talent/requests" || route.path.startsWith("/talent/requests/")) return <RequireVerified><Requests /></RequireVerified>;
  if (route.path === "/talent/admin") return <RequireVerified><Admin /></RequireVerified>;
  return (
    <RequireVerified>
      <section className="plate p-[var(--space-4)] text-center">
        <h1 className="text-2xl font-bold">That page is not part of the pilot yet</h1>
        <p className="mt-2 text-sm text-muted-foreground">Discovery, briefs, requests, and your privacy center are listed in the marketplace menu.</p>
      </section>
    </RequireVerified>
  );
}

export default function MarketplaceApp({ route }: { route: Route }) {
  if (!marketplaceConfig.configured) {
    return (
      <MarketplaceShell route={route.path}>
        <section className="plate p-[var(--space-4)] text-center">
          <h1 className="text-2xl font-bold">The talent exchange is not switched on here yet</h1>
          <p className="mt-2 text-sm text-muted-foreground">This deployment is missing its marketplace configuration. Everything else on the site works as usual.</p>
        </section>
      </MarketplaceShell>
    );
  }
  return (
    <AuthProvider>
      <MarketplaceShell route={route.path}>
        <MarketplaceRoutes route={route} />
      </MarketplaceShell>
    </AuthProvider>
  );
}
