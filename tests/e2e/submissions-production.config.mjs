import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const baseURL = process.env.E2E_BASE_URL;
if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(baseURL)) {
  throw new Error("Production submissions browser tests require a loopback base URL.");
}

export default defineConfig({
  testDir: path.dirname(fileURLToPath(import.meta.url)),
  timeout: 60_000,
  workers: 1,
  maxFailures: 1,
  expect: { timeout: 10_000 },
  use: { baseURL, trace: "retain-on-failure" },
});
