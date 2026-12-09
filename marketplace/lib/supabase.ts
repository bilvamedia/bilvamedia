import { createClient } from "@supabase/supabase-js";
import { marketplaceConfig } from "../config";

export const supabase = createClient(marketplaceConfig.supabaseUrl, marketplaceConfig.supabaseAnonKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
    storageKey: "takeok-marketplace-auth",
  },
});
