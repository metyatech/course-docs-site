import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureSource = path.join(projectRoot, "tests", "fixtures", "optional-goals");
const standardConfigs = ["tests/e2e/playwright.config.mjs", "tests/e2e/playwright.ci.config.mjs"];
const dedicatedConfig = "tests/e2e/submissions-production.config.mjs";
const dedicatedSpecNames = ["course-docs-smoke.spec.cjs", "firestore-submissions.spec.cjs"];

const safeEnvironment = () =>
  Object.fromEntries(
    ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PROCESSOR_ARCHITECTURE"]
      .filter((key) => process.env[key])
      .map((key) => [key, process.env[key]]),
  );

const listTests = (config, extraArgs = [], overrides = {}) => {
  const result = spawnSync(
    process.execPath,
    ["scripts/run-playwright.mjs", "test", "-c", config, "--list", ...extraArgs],
    {
      cwd: projectRoot,
      env: {
        ...safeEnvironment(),
        COURSE_CONTENT_SOURCE: fixtureSource,
        ...overrides,
      },
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    },
  );

  assert.equal(result.error, undefined, `${config} discovery failed to launch.`);
  assert.equal(result.status, 0, `${config} discovery failed:\n${result.stderr}`);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /https?:\/\//u);
  return result.stdout;
};

const listedTestCount = (output) => {
  const match = /Total: (\d+) tests? in \d+ files?/u.exec(output);
  assert.ok(match, `Playwright did not report a test count:\n${output}`);
  return Number(match[1]);
};

const listedFileNames = (output) =>
  [...output.matchAll(/\b([\w-]+\.spec\.cjs):\d+:\d+\b/gu)].map((match) => match[1]);

const assertOrdinaryDiscovery = (output, config, { requireSmokeSpec = true } = {}) => {
  assert.ok(listedTestCount(output) > 0, `${config} unexpectedly discovered no tests.`);
  assert.equal(
    output.includes("firestore-submissions.spec.cjs"),
    false,
    `${config} included the emulator-only Firebase spec.`,
  );
  if (requireSmokeSpec) {
    assert.ok(
      output.includes("course-docs-smoke.spec.cjs"),
      `${config} stopped discovering the ordinary submissions smoke spec.`,
    );
  }
};

test("ordinary Playwright configs discover without Firebase env and retain CI shard coverage", () => {
  for (const config of standardConfigs) {
    const output = listTests(config);
    assertOrdinaryDiscovery(output, config);
  }

  const fullSuite = listTests(standardConfigs[1]);
  const firstShard = listTests(standardConfigs[1], ["--shard=1/2"]);
  const secondShard = listTests(standardConfigs[1], ["--shard=2/2"]);
  const fullCount = listedTestCount(fullSuite);
  const firstCount = listedTestCount(firstShard);
  const secondCount = listedTestCount(secondShard);

  assert.equal(firstCount + secondCount, fullCount);
  assert.ok(firstCount > 0 && secondCount > 0);
  assertOrdinaryDiscovery(firstShard, "CI shard 1/2", { requireSmokeSpec: false });
  assertOrdinaryDiscovery(secondShard, "CI shard 2/2", { requireSmokeSpec: false });
});

test("dedicated submissions config collects only the spec for its synthetic mode", () => {
  const loopback = "http://127.0.0.1:43127";
  const modes = [
    { mode: "supabase-smoke", expectedSpec: "course-docs-smoke.spec.cjs", expectedCount: 3 },
    { mode: "writable", expectedSpec: "firestore-submissions.spec.cjs", expectedCount: 1 },
    { mode: "read-only", expectedSpec: "firestore-submissions.spec.cjs", expectedCount: 1 },
  ];

  for (const { mode, expectedSpec, expectedCount } of modes) {
    const output = listTests(dedicatedConfig, [], {
      E2E_BASE_URL: loopback,
      E2E_FIRESTORE_MODE: mode,
    });
    assert.equal(
      listedTestCount(output),
      expectedCount,
      `${mode} selected an unexpected test count.`,
    );
    assert.deepEqual([...new Set(listedFileNames(output))], [expectedSpec]);
    for (const specName of dedicatedSpecNames) {
      if (specName !== expectedSpec) assert.equal(output.includes(specName), false);
    }
  }
});

test("dedicated submissions config fails closed for missing mode or non-loopback base URL", () => {
  const invalidConfigurations = [
    { E2E_BASE_URL: "http://127.0.0.1:43127" },
    { E2E_BASE_URL: "https://example.invalid", E2E_FIRESTORE_MODE: "writable" },
  ];

  for (const overrides of invalidConfigurations) {
    const result = spawnSync(
      process.execPath,
      ["scripts/run-playwright.mjs", "test", "-c", dedicatedConfig, "--list"],
      {
        cwd: projectRoot,
        env: { ...safeEnvironment(), COURSE_CONTENT_SOURCE: fixtureSource, ...overrides },
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true,
      },
    );
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /https?:\/\//u);
  }
});
