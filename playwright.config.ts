import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "@playwright/test";

// The spec's helpers read process.env at module load; Playwright does not load .env files itself.
// The browser app gets VITE_* from Vite, and the Edge Functions live on the hosted project
// (MARKETPLACE_FUNCTIONS_URL), so no local functions server is started here.
if (existsSync(".env.local")) {
  for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2];
  }
}

export default defineConfig({
  testDir: "./tests",
  testMatch: "marketplace-e2e.spec.ts",
  fullyParallel: false,
  workers: 1,
  // A lifecycle case drives several hosted OTP sign-ins plus their round trips; the 30s default ends
  // the test while the server is still legitimately working. Assertions keep their own budgets.
  timeout: 180_000,
  expect: { timeout: 20_000 },

  use: {
    baseURL: "http://127.0.0.1:5173",
    viewport: { width: 390, height: 844 },
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run dev:marketplace",
    url: "http://127.0.0.1:5173/talent",
    reuseExistingServer: true,
    timeout: 120000,
  },
});
