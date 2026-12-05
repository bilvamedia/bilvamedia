import { createHash } from "node:crypto";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { MarketplaceError } from "../../../../marketplace/domain/errors.ts";
import { serviceDb } from "./db.ts";

export async function enforceRateLimit(
  request: Request,
  actorId: string | null,
  action: string,
  limit: number,
  windowSeconds = 60,
  db: SupabaseClient = serviceDb(),
): Promise<void> {
  let subject: string;
  if (actorId) {
    subject = `user:${actorId}`;
  } else {
    const salt = Deno.env.get("MARKETPLACE_RATE_LIMIT_SALT");
    if (!salt) throw new MarketplaceError(500, "configuration_error", "Rate limiting is not configured");
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
    subject = `public:${createHash("sha256").update(`${salt}:${ip}`).digest("hex")}`;
  }
  const { error } = await db.rpc("marketplace_rate_limit_check", {
    p_subject: subject, p_action: action, p_limit: limit, p_window_seconds: windowSeconds,
  });
  if (error?.message.startsWith("rate_limited:")) {
    throw new MarketplaceError(429, "rate_limited", "Too many requests; try again later");
  }
  if (error) throw error;
}
