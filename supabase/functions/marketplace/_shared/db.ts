import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

function required(value: string | undefined): string {
  if (!value) throw new Error("Supabase environment is incomplete");
  return value;
}

const url = required(Deno.env.get("SUPABASE_URL") ?? Deno.env.get("VITE_SUPABASE_URL"));
const anonKey = required(Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("VITE_SUPABASE_ANON_KEY"));
const serviceKey = required(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));

export function serviceDb(): SupabaseClient {
  return createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

export function userDb(request: Request): SupabaseClient {
  const authorization = request.headers.get("Authorization");
  if (!authorization) throw new Error("Authorization header is required");
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: authorization } },
  });
}
