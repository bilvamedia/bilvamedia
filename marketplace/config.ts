export const marketplaceConfig = {
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
  supabaseAnonKey: import.meta.env.VITE_SUPABASE_ANON_KEY,
  functionsUrl: (import.meta.env.VITE_MARKETPLACE_FUNCTIONS_URL ?? `${import.meta.env.VITE_SUPABASE_URL}/functions/v1`).replace(/\/$/, ""),
  siteUrl: import.meta.env.VITE_MARKETPLACE_SITE_URL ?? window.location.origin,
} as const;

if (!marketplaceConfig.supabaseUrl || !marketplaceConfig.supabaseAnonKey) {
  throw new Error("Marketplace Supabase configuration is missing");
}
