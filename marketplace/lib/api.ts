import { marketplaceConfig } from "../config";
import { getSupabase } from "./supabase";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export function actionQuery(action: string): string {
  const separator = action.indexOf("&");
  const name = separator === -1 ? action : action.slice(0, separator);
  const query = separator === -1 ? "" : action.slice(separator + 1);
  const search = new URLSearchParams({ action: name });
  // A trailing action= would silently send the request to a different action than the caller named.
  for (const [key, value] of new URLSearchParams(query)) {
    if (key === "action") throw new Error(`actionQuery("${action}") carries a trailing action= key`);
    search.set(key, value);
  }
  return search.toString();
}

export function actionUrl(action: string): string {
  return `${marketplaceConfig.functionsUrl}/marketplace?${actionQuery(action)}`;
}

export async function marketplaceApi<T>(
  action: string,
  options: { method?: "GET" | "POST" | "PATCH"; body?: unknown; idempotencyKey?: string } = {},
): Promise<T> {
  const { data } = await getSupabase().auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new ApiError(401, "unauthorized", "Sign in is required");

  const response = await fetch(actionUrl(action), {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  const payload = await response.json().catch(() => ({ ok: false, error: { code: "invalid_response", message: "The marketplace returned an unreadable response" } }));
  if (!response.ok || payload.ok !== true) {
    throw new ApiError(response.status, payload.error?.code ?? "request_failed", payload.error?.message ?? "The request failed");
  }
  return payload as T;
}

export async function marketplacePublicApi<T>(
  action: string,
  options: { method?: "POST"; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(actionUrl(action), {
    method: options.method ?? "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options.body ?? {}),
  });
  const payload = await response.json().catch(() => ({ ok: false, error: { code: "invalid_response", message: "The marketplace returned an unreadable response" } }));
  if (!response.ok || payload.ok !== true) {
    throw new ApiError(response.status, payload.error?.code ?? "request_failed", payload.error?.message ?? "The request failed");
  }
  return payload as T;
}
