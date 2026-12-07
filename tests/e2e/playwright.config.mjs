import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { createPlaywrightWebServerEnv } from "../test-harness-env.mjs";

const host = process.env.E2E_HOST ?? "localhost";
const portFromEnv = process.env.E2E_PORT ? Number(process.env.E2E_PORT) : 3101;
const port = Number.isFinite(portFromEnv) ? portFromEnv : 3101;

const baseURL = process.env.E2E_BASE_URL ?? `http://${host}:${port}`;
const maxFailuresEnv = process.env.PLAYWRIGHT_MAX_FAILURES;
const maxFailures =
  maxFailuresEnv && Number.isFinite(Number(maxFailuresEnv)) ? Number(maxFailuresEnv) : 1;
const submissionsFixtureEnv =
  process.env.E2E_SUBMISSIONS_READ_ONLY_FIXTURE === "true"
    ? {
        SUBMISSIONS_BACKEND: "supabase",
        SUBMISSIONS_READ_ONLY: "true",
        NEXT_PUBLIC_SUPABASE_URL: "https://supabase-fixture.invalid",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "fixture-anon-key",
        NEXT_PUBLIC_WORKS_BASE_URL: "https://works-fixture.invalid",
      }
    : {};

export default defineConfig({
  testDir: fileURLToPath(new URL(".", import.meta.url)),
  testIgnore: "**/firestore-submissions.spec.cjs",
  timeout: 60_000,
  workers: process.env.CI ? 1 : undefined,
  maxFailures,
  expect: {
    timeout: 10_000,
  },
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
  webServer: {
    command: `npm run dev -- --port ${port}`,
    cwd: process.cwd(),
    env: createPlaywrightWebServerEnv({
      label: "playwright-webserver",
      env: process.env,
      overrides: submissionsFixtureEnv,
    }),
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
