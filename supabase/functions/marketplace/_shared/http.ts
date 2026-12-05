import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "npm:zod@3.25.76";
import { MarketplaceError } from "../../../../marketplace/domain/errors.ts";

const allowedOrigins = (Deno.env.get("MARKETPLACE_ALLOWED_ORIGINS") ?? "http://127.0.0.1:5173,https://takeok-entertainments.netlify.app")
  .split(",").map((value) => value.trim()).filter(Boolean);
const context = new AsyncLocalStorage<{ correlationId: string }>();

export function correlationId(request: Request): string {
  return context.getStore()?.correlationId ?? crypto.randomUUID();
}

export async function withRequestContext<T>(request: Request, work: () => Promise<T>): Promise<T> {
  const supplied = request.headers.get("X-Correlation-ID");
  const id = supplied && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(supplied)
    ? supplied : crypto.randomUUID();
  return context.run({ correlationId: id }, work);
}

export function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,PATCH,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type,Idempotency-Key,X-Correlation-ID",
    "Access-Control-Max-Age": "600",
    "Vary": "Origin",
  };
}

export function json(body: unknown, status = 200, request?: Request): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Correlation-ID": correlationId(request ?? new Request("http://localhost")),
      ...(request ? corsHeaders(request) : {}),
    },
  });
}

export function queryParams(request: Request, allowed: string[]): URLSearchParams {
  const params = new URL(request.url).searchParams;
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!allowed.includes(key) || seen.has(key) || !params.get(key) || params.get(key)!.length > 128) {
      throw new MarketplaceError(422, "validation_failed", "Query parameters are invalid or duplicated");
    }
    seen.add(key);
  }
  if (params.getAll("action").length !== 1) {
    throw new MarketplaceError(422, "validation_failed", "Exactly one action is required");
  }
  return params;
}

export function requestIdParam(request: Request): string {
  const value = queryParams(request, ["action", "request_id"]).get("request_id") ?? "";
  const parsed = z.string().uuid().safeParse(value);
  if (!parsed.success) throw new MarketplaceError(422, "validation_failed", "request_id is invalid");
  return parsed.data;
}

export async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let byteCount = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        byteCount += value.byteLength;
        if (byteCount > 65_536) {
          await reader.cancel().catch(() => {});
          throw new MarketplaceError(413, "payload_too_large", "JSON bodies cannot exceed 64 KiB");
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  let raw: unknown = null;
  try { raw = text ? JSON.parse(text) : null; } catch { raw = null; }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new MarketplaceError(422, "validation_failed", parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
  }
  return parsed.data;
}

export function errorResponse(error: unknown, request?: Request): Response {
  const id = correlationId(request ?? new Request("http://localhost"));
  if (error instanceof MarketplaceError) {
    return json({ ok: false, error: { code: error.code, message: error.message }, correlationId: id }, error.status, request);
  }
  console.error("marketplace_unhandled_error", JSON.stringify({
    correlationId: id,
    errorType: error instanceof Error ? error.name : "Unknown",
  }));
  return json({ ok: false, error: { code: "internal_error", message: "The marketplace could not complete this action" }, correlationId: id }, 500, request);
}
