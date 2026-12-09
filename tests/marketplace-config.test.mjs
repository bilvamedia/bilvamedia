import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "vite";

const root = process.cwd();
const emptyEnvDir = mkdtempSync(join(root, ".t6-env-"));
const viteEnvKeys = Object.keys(process.env).filter((key) => key.startsWith("VITE_"));

async function loadWithEnv(envDir, entry, { withEnv = true } = {}) {
  const saved = new Map(viteEnvKeys.map((key) => [key, process.env[key]]));
  if (!withEnv) for (const key of viteEnvKeys) delete process.env[key];
  const vite = await createServer({ root, envDir, logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true }, appType: "custom" });
  if (!withEnv) for (const [key, value] of saved) process.env[key] = value;
  try {
    return { module: await vite.ssrLoadModule(entry) };
  } catch (error) {
    return { error };
  } finally {
    await vite.close();
  }
}

test("the marketplace config module loads without environment values", async () => {
  const { module, error } = await loadWithEnv(emptyEnvDir, "/marketplace/config.ts", { withEnv: false });
  assert.equal(error, undefined, String(error?.message ?? error));
  assert.equal(module.marketplaceConfig.configured, false);
  assert.equal(typeof module.marketplaceConfig.problem, "string");
});

test("the auth module loads without environment values so a misconfigured deploy cannot blank the site", async () => {
  const { module, error } = await loadWithEnv(emptyEnvDir, "/marketplace/lib/auth.tsx", { withEnv: false });
  assert.equal(error, undefined, String(error?.message ?? error));
  assert.equal(typeof module.AuthProvider, "function");
});

test("reading the client while unconfigured reports the missing variable names", async () => {
  const { module, error } = await loadWithEnv(emptyEnvDir, "/marketplace/lib/supabase.ts", { withEnv: false });
  assert.equal(error, undefined, String(error?.message ?? error));
  assert.throws(() => module.getSupabase(), /VITE_SUPABASE_URL|VITE_SUPABASE_ANON_KEY/);
});

test("with environment values present one client is created and reused", async () => {
  const { module, error } = await loadWithEnv(root, "/marketplace/lib/supabase.ts");
  assert.equal(error, undefined, String(error?.message ?? error));
  assert.equal(module.getSupabase(), module.getSupabase());
  rmSync(emptyEnvDir, { force: true, recursive: true });
});
