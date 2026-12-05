import { createHash } from "node:crypto";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { correlationId } from "./http.ts";

const metadataAllowlist = new Set([
  "count", "safeCount", "status", "previousStatus", "nextStatus", "role", "type", "kind",
  "mimeType", "sizeBytes", "width", "height", "durationMs", "version", "policyVersion", "locale",
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(metadata).filter(([key, value]) => {
    const scalar = value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value));
    return scalar && (metadataAllowlist.has(key) || (key.endsWith("Id") && typeof value === "string" && uuid.test(value)));
  }));
}

export async function audit(
  db: SupabaseClient,
  actorId: string,
  action: string,
  subjectType: string,
  subjectId: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  const { error } = await db.from("audit_events").insert({
    actor_id: actorId, action, subject_type: subjectType,
    subject_id: subjectType === "storage_object" ? createHash("sha256").update(subjectId).digest("hex") : subjectId,
    metadata: safeMetadata(metadata), correlation_id: correlationId(new Request("http://localhost")),
  });
  if (error) throw error;
}
