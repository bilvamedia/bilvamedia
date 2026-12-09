const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

// The marketplace must never take the whole site down when its variables are
// absent: an unconfigured deploy renders a notice inside /talent instead of
// crashing at import time.
const problem = !supabaseUrl
  ? "VITE_SUPABASE_URL is not set"
  : !supabaseAnonKey
    ? "VITE_SUPABASE_ANON_KEY is not set"
    : null;

export const marketplaceConfig = {
  supabaseUrl,
  supabaseAnonKey,
  functionsUrl: `${(import.meta.env.VITE_MARKETPLACE_FUNCTIONS_URL ?? `${supabaseUrl}/functions/v1`) as string}`.replace(/\/$/, ""),
  siteUrl: import.meta.env.VITE_MARKETPLACE_SITE_URL ?? (typeof window !== "undefined" ? window.location.origin : ""),
  configured: problem === null,
  problem,
} as const;
