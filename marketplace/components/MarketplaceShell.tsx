import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import { CurtainBand } from "@/marketplace/components/Illustrations";
import { useAuth } from "@/marketplace/lib/auth";

const NAV = [
  { to: "/talent/discover", label: "Discover" },
  { to: "/talent/briefs", label: "Briefs" },
  { to: "/talent/requests", label: "Requests" },
  { to: "/talent/profile/edit", label: "My profile" },
];

export function MarketplaceShell({ children, route }: { children: ReactNode; route: string }) {
  const { user, signOut } = useAuth();
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-30 border-b border-hairline backdrop-blur-md" style={{ background: "color-mix(in srgb, var(--site-bg) 88%, transparent)" }}>
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-[var(--space-4)] gap-y-2 px-[var(--space-3)] py-[var(--space-2)] sm:px-[var(--space-4)]">
          <Link to="/talent" className="flex items-center gap-[var(--space-2)]">
            <img src="/mark.svg" alt="" className="h-10 w-10 shrink-0" />
            <span className="font-display text-xl sm:text-2xl">TAKEOK TALENT EXCHANGE</span>
          </Link>
          <nav aria-label="Marketplace" className="scrollbar-none order-3 -mx-1 w-full overflow-x-auto px-1 lg:order-2 lg:w-auto lg:flex-1 lg:justify-end">
            <ul className="flex flex-wrap gap-1">
              {NAV.map((item) => (
                <li key={item.to}>
                  <Link to={item.to} className="pill" {...(route === item.to ? { "aria-current": "page" as const } : {})}>{item.label}</Link>
                </li>
              ))}
              {(user?.role === "moderator" || user?.role === "admin") ? <li><Link to="/talent/admin" className="pill">Admin</Link></li> : null}
              {user ? <li><Link to="/talent/privacy" className="pill">Privacy</Link></li> : null}
            </ul>
          </nav>
          {user ? <button type="button" className="pill order-2" onClick={signOut}>Sign out</button> : <Link to="/talent/auth" className="pill order-2">Sign in</Link>}
        </div>
      </header>
      <CurtainBand />
      <main className="mx-auto w-full max-w-7xl flex-1 px-[var(--space-3)] py-[var(--space-4)] sm:px-[var(--space-4)]">{children}</main>
      <CurtainBand />
      <footer className="border-t-0 px-[var(--space-3)] py-[var(--space-4)] text-xs text-muted-foreground">
        <div className="mx-auto flex max-w-7xl flex-wrap justify-between gap-2">
          <span>Adults only · India-first · verified professionals</span>
          <Link to="/" className="inline-flex min-h-6 items-center hover:text-[color:var(--site-accent-text)]">Back to Takeok Entertainments</Link>
        </div>
      </footer>
    </div>
  );
}
