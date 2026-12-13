import { useEffect, useState, type AnchorHTMLAttributes, type CSSProperties, type ReactNode } from "react";

export type Route = { path: string; params: URLSearchParams };

const POP = "takeok:route";
const PORTAL_PREFIX = "/talent";

/* A `talent.` host is the portal's own address, so its pages belong at the root of it rather than
   under a doubled prefix. Only the URL changes — the app keeps matching logical /talent routes —
   which leaves the news host and every existing link exactly as they were. */
export function isMarketplaceHost(
  hostname = typeof window === "undefined" ? "" : window.location.hostname,
): boolean {
  return hostname.split(".")[0].toLowerCase() === "talent";
}

/** Logical route -> what goes in the address bar and every rendered href. */
export function hrefFor(path: string, hostname?: string): string {
  const to = path.startsWith("/") ? path : `/${path}`;
  if (!isMarketplaceHost(hostname)) return to;
  if (to === PORTAL_PREFIX) return "/";
  return to.startsWith(`${PORTAL_PREFIX}/`) ? to.slice(PORTAL_PREFIX.length) : to;
}

/** Address bar -> the route the app switches on. Already-prefixed urls pass through so old links hold. */
export function logicalPath(url: string, hostname?: string): string {
  const to = url.startsWith("/") ? url : `/${url}`;
  if (!isMarketplaceHost(hostname)) return to;
  if (to === "/") return PORTAL_PREFIX;
  if (to === PORTAL_PREFIX || to.startsWith(`${PORTAL_PREFIX}/`)) return to;
  return PORTAL_PREFIX + to;
}

function read(): Route {
  return { path: logicalPath(window.location.pathname || "/"), params: new URLSearchParams(window.location.search) };
}

export function useRoute(): Route {
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const onChange = () => setRoute(read());
    window.addEventListener("popstate", onChange);
    window.addEventListener(POP, onChange);
    return () => {
      window.removeEventListener("popstate", onChange);
      window.removeEventListener(POP, onChange);
    };
  }, []);
  return route;
}

export function navigate(to: string): void {
  const next = hrefFor(to);
  if (window.location.pathname + window.location.search !== next) {
    window.history.pushState({}, "", next);
    window.dispatchEvent(new Event(POP));
  }
  window.scrollTo({ top: 0 });
}

export function Link({
  to,
  className,
  style,
  children,
  onNavigate,
  ...rest
}: {
  to: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  onNavigate?: () => void;
} & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  const href = hrefFor(to);
  return (
    <a
      href={href}
      className={className}
      style={style}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        navigate(href);
        onNavigate?.();
      }}
      {...rest}
    >
      {children}
    </a>
  );
}
