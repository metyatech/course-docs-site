import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const baseURL = process.env.E2E_BASE_URL;
if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(baseURL)) {
  throw new Error("Production submissions browser tests require a loopback base URL.");
}

const mode = process.env.E2E_FIRESTORE_MODE;
if (mode !== "writable" && mode !== "read-only") {
  throw new Error(
    "Firebase submissions browser tests require E2E_FIRESTORE_MODE to be writable or read-only.",
  );
}

export default defineConfig({
  testDir: path.dirname(fileURLToPath(import.meta.url)),
  testMatch: "**/firestore-submissions.spec.cjs",
  timeout: 60_000,
  workers: 1,
  maxFailures: 1,
  expect: { timeout: 10_000 },
  use: { baseURL, trace: "retain-on-failure" },
});
