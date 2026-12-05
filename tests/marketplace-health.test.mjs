import assert from "node:assert/strict";
import { test } from "node:test";

const base = process.env.MARKETPLACE_FUNCTIONS_URL ?? "http://127.0.0.1:54321/functions/v1/marketplace";
const supabaseUrl = process.env.VITE_SUPABASE_URL ?? "http://127.0.0.1:54321";
const approvedHostedSupabaseUrl = "https://vqftiupivwnqurdztxzi.supabase.co";
const approvedHostedFunctionsUrl = `${approvedHostedSupabaseUrl}/functions/v1/marketplace`;
const localHostnames = ["localhost", "127.0.0.1", "[::1]"];
const isLocalFunctions = localHostnames.includes(new URL(base).hostname);
const isLocalSupabase = localHostnames.includes(new URL(supabaseUrl).hostname);

if (!isLocalFunctions && base !== approvedHostedFunctionsUrl) {
  throw new Error("Refusing function access: only the approved development URL is allowed");
}
if (!isLocalSupabase && supabaseUrl !== approvedHostedSupabaseUrl) {
  throw new Error("Refusing database access: only the approved development URL is allowed");
}
if (isLocalFunctions !== isLocalSupabase) throw new Error("Refusing mixed local and hosted test targets");

const hostedTestsEnabled = base === approvedHostedFunctionsUrl && supabaseUrl === approvedHostedSupabaseUrl &&
  process.env.MARKETPLACE_HOSTED_DB_TESTS === "true";
const runtimeTestsEnabled = hostedTestsEnabled || (isLocalFunctions && isLocalSupabase);

test("marketplace health endpoint is available without authentication", { skip: !runtimeTestsEnabled }, async () => {
  const response = await fetch(`${base}?action=health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: "takeok-marketplace" });
});
