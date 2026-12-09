import type { Route } from "@/lib/router";
import { AuthProvider } from "@/marketplace/lib/auth";
import { MarketplaceShell } from "@/marketplace/components/MarketplaceShell";
import { RequireVerified } from "@/marketplace/components/RequireVerified";
import Landing from "@/marketplace/pages/Landing";
import Auth from "@/marketplace/pages/Auth";

export default function MarketplaceApp({ route }: { route: Route }) {
  return (
    <AuthProvider>
      <MarketplaceShell route={route.path}>
        {route.path === "/talent" ? <Landing /> : route.path === "/talent/auth" ? <Auth /> : (
          <RequireVerified>
            <section className="plate p-[var(--space-4)]">
              <h1 className="text-2xl font-bold">Marketplace setup is in progress</h1>
              <p className="mt-2 text-sm text-muted-foreground">Discovery, briefs, requests, agreements, and administration arrive in the next implementation tasks.</p>
            </section>
          </RequireVerified>
        )}
      </MarketplaceShell>
    </AuthProvider>
  );
}
