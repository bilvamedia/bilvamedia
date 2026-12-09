import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { marketplaceConfig } from "../config";

let client: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient {
  if (!marketplaceConfig.configured) throw new Error(marketplaceConfig.problem ?? "The marketplace is not configured");
  client ??= createClient(marketplaceConfig.supabaseUrl, marketplaceConfig.supabaseAnonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storageKey: "takeok-marketplace-auth",
    },
  });
  return client;
}
