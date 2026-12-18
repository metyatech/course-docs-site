import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  checkoutLogContains,
  dispatchAndWait,
  findReleaseRun,
} from "../scripts/dispatch-course-deployment.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readProjectFile = (relativePath) => fs.readFile(path.join(projectRoot, relativePath), "utf8");
test("shared deploy workflow checks out the selected runtime and defaults to production-runtime", async () => {
  const workflow = await readProjectFile(".github/workflows/deploy-course.yml");
  assert.match(
    workflow,
    /shared_runtime_ref:[\s\S]*?required:\s*false[\s\S]*?default:\s*production-runtime/u,
  );
  assert.match(
    workflow,
    /repository:\s*metyatech\/course-docs-site[\s\S]*?ref:\s*\$\{\{ inputs\.shared_runtime_ref \}\}/u,
  );
  assert.match(workflow, /Shared runtime SHA: \$\{SHARED_RUNTIME_SHA\}/u);
  assert.match(workflow, /Content SHA: \$\{CONTENT_SHA\}/u);
});

test("release supports manual dispatch and filters automatic CI completion before privileged jobs", async () => {
  const workflowDirectory = path.join(projectRoot, ".github", "workflows");
  const files = await fs.readdir(workflowDirectory);
  assert.ok(!files.includes("redeploy-content-sites.yml"));
  const releaseWorkflow = await readProjectFile(".github/workflows/release-shared-runtime.yml");
  const parsed = YAML.parse(releaseWorkflow);
  assert.ok(parsed.on.workflow_dispatch);
  assert.equal(parsed.on.workflow_dispatch.inputs.target_sha.required, false);
  assert.deepEqual(parsed.on.workflow_run, { workflows: ["CI"], types: ["completed"] });
  assert.equal(parsed.concurrency.group, "course-docs-site-production-runtime-release");
  assert.equal(parsed.concurrency["cancel-in-progress"], false);
  assert.deepEqual(parsed.permissions, { actions: "read", contents: "write" });
  assert.equal(parsed.jobs.preflight.if.includes("github.event_name == 'workflow_dispatch'"), true);
  assert.match(parsed.jobs.preflight.if, /workflow_run\.name == 'CI'/u);
  assert.match(parsed.jobs.preflight.if, /workflow_run\.event == 'push'/u);
  assert.match(parsed.jobs.preflight.if, /workflow_run\.head_branch == 'main'/u);
  assert.match(parsed.jobs.preflight.if, /workflow_run\.conclusion == 'success'/u);
  assert.doesNotMatch(parsed.jobs.preflight.if, /pull_request|failure|cancelled/u);
  assert.match(
    releaseWorkflow,
    /github\.event_name == 'workflow_run' && github\.event\.workflow_run\.head_sha/u,
  );
  assert.match(releaseWorkflow, /TARGET_SHA_INPUT:-\$WORKFLOW_SHA/u);
  assert.equal(parsed.name, "Release shared runtime");
});

test("release scope gates only the automatic delivery path after existing validation", async () => {
  const workflow = YAML.parse(
    await readProjectFile(".github/workflows/release-shared-runtime.yml"),
  );
  const preflight = workflow.jobs.preflight;
  const step = (id) => {
    const match = preflight.steps.find((candidate) => candidate.id === id);
    assert.ok(match, `Expected preflight to define the ${id} step.`);
    return match;
  };
  const stepByName = (name) => {
    const match = preflight.steps.find((candidate) => candidate.name === name);
    assert.ok(match, `Expected preflight to define the ${name} step.`);
    return match;
  };

  assert.equal(preflight.outputs.release_required, "${{ steps.scope.outputs.release_required }}");
  assert.equal(step("scope").run, "node scripts/classify-shared-runtime-release.mjs");
  assert.equal(step("scope").env.PREVIOUS_SHA, "${{ steps.release.outputs.previous_sha }}");
  assert.equal(step("scope").env.TARGET_SHA, "${{ steps.release.outputs.target_sha }}");
  assert.equal(step("scope").env.RELEASE_EVENT_NAME, "${{ github.event_name }}");
  assert.ok(step("release").run.includes("^([0-9a-f]{40}|[0-9a-f]{64})$"));
  assert.match(
    step("release").run,
    /actions\/workflows\/ci\.yml\/runs\?head_sha=\$\{TARGET_SHA\}&event=push/u,
  );
  assert.match(
    step("release").run,
    /repos\/metyatech\/course-docs-site\/git\/ref\/heads\/production-runtime/u,
  );
  assert.match(step("release").run, /ref\.ref !== "refs\/heads\/production-runtime"/u);
  assert.ok(step("release").run.includes("[\\da-f]{40}|[\\da-f]{64}"));
  assert.match(step("release").run, /\[ "\$PREVIOUS_SHA" = "\$TARGET_SHA" \]/u);
  assert.match(
    step("release").run,
    /git merge-base --is-ancestor "\$PREVIOUS_SHA" "\$TARGET_SHA"/u,
  );
  assert.equal(
    stepByName("Validate release scope result").env.RELEASE_REQUIRED,
    "${{ steps.scope.outputs.release_required }}",
  );
  assert.match(stepByName("Validate release scope result").run, /case "\$RELEASE_REQUIRED" in/u);
  assert.match(stepByName("Validate release scope result").run, /GITHUB_STEP_SUMMARY/u);
  assert.ok(
    preflight.steps.indexOf(step("release")) < preflight.steps.indexOf(step("scope")),
    "The diff classifier must run after target, CI, pointer, and ancestry validation.",
  );
  for (const name of [
    "Install npm 11.19.1",
    "Install",
    "Discover and validate all production callers",
  ]) {
    assert.equal(
      stepByName(name).if,
      "${{ steps.scope.outputs.release_required == 'true' }}",
      `${name} must not run for a skipped release.`,
    );
  }
  assert.ok(
    preflight.steps.indexOf(step("scope")) <
      preflight.steps.indexOf(stepByName("Install npm 11.19.1")),
    "Release dependencies must be installed only after the scope decision.",
  );

  assert.equal(
    workflow.jobs.deploy.if,
    "${{ needs.preflight.outputs.release_required == 'true' }}",
  );
  assert.match(workflow.jobs.smoke.if, /release_required == 'true'/u);
  assert.match(workflow.jobs.smoke.if, /needs\.deploy\.result == 'success'/u);
  assert.match(workflow.jobs["advance-production-runtime"].if, /release_required == 'true'/u);
  assert.match(
    workflow.jobs["advance-production-runtime"].if,
    /needs\.smoke\.result == 'success'/u,
  );
  for (const job of [workflow.jobs.smoke, workflow.jobs["advance-production-runtime"]]) {
    assert.doesNotMatch(job.if, /always\(\)/u);
  }

  const releaseScript = await readProjectFile("scripts/classify-shared-runtime-release.mjs");
  assert.match(releaseScript, /shell: false/u);
  assert.match(
    releaseScript,
    /"--raw",\s*"-z",\s*"--no-renames",\s*"--no-ext-diff",\s*"--no-textconv",\s*"--no-abbrev"/u,
  );
  assert.match(releaseScript, /baseSha,\s*targetSha,\s*"--"/u);
  assert.doesNotMatch(releaseScript, /event\.before|HEAD\^|HEAD\^\^/u);
});

test("release verifies main CI and history, dispatches exact SHA, then smoke-tests before pointer update", async () => {
  const workflow = await readProjectFile(".github/workflows/release-shared-runtime.yml");
  assert.match(
    workflow,
    /Checkout shared history[\s\S]*?Setup Node[\s\S]*?actions\/setup-node@v6/u,
  );
  assert.match(workflow, /Install npm 11\.19\.1[\s\S]*?run: npm install --global npm@11\.19\.1/u);
  assert.match(workflow, /target_sha:[\s\S]*?required:\s*false/u);
  assert.match(workflow, /TARGET_SHA_INPUT:-\$WORKFLOW_SHA/u);
  assert.match(workflow, /git merge-base --is-ancestor "\$TARGET_SHA" origin\/main/u);
  assert.match(
    workflow,
    /actions\/workflows\/ci\.yml\/runs\?head_sha=\$\{TARGET_SHA\}&event=push/u,
  );
  assert.match(workflow, /discover-course-repositories\.mjs --kind release/u);
  assert.match(workflow, /COURSE_CONTENT_REDEPLOY_TOKEN/u);
  assert.match(workflow, /TARGET_SHA: \$\{\{ needs\.preflight\.outputs\.target_sha \}\}/u);
  assert.match(workflow, /needs: \[preflight, deploy\]/u);
  assert.match(workflow, /run: node scripts\/smoke-production-sites\.mjs/u);

  const advanceJob = workflow.slice(workflow.indexOf("  advance-production-runtime:"));
  assert.match(advanceJob, /needs: \[preflight, deploy, smoke\]/u);
  assert.match(
    advanceJob,
    /needs\.deploy\.result == 'success'[\s\S]*needs\.smoke\.result == 'success'/u,
  );
  assert.match(advanceJob, /git merge-base --is-ancestor "\$CURRENT_SHA" "\$TARGET_SHA"/u);
  assert.match(advanceJob, /-F force=false/u);
  assert.doesNotMatch(advanceJob, /-F force=true/u);
});

test("dispatch helper selects one correlated workflow run and verifies content and runtime checkout SHAs", async () => {
  const targetSha = "a".repeat(40);
  const contentSha = "b".repeat(40);
  const repository = "metyatech/sample-course-docs";
  const releaseId = "42-1";
  const title = `Deploy [shared-runtime-release:${releaseId}] with ${targetSha}`;
  const run = {
    databaseId: 123,
    event: "workflow_dispatch",
    displayTitle: title,
    headBranch: "master",
    headSha: contentSha,
    status: "completed",
    conclusion: "success",
    url: "https://github.com/metyatech/sample-course-docs/actions/runs/123",
  };
  const log = [
    "Run actions/checkout@v6",
    `  ref: ${contentSha}`,
    "  path: course-content",
    `  repository: ${repository}`,
    "Run actions/checkout@v6",
    `  ref: ${targetSha}`,
    "  path: site",
    "  repository: metyatech/course-docs-site",
    `  shared_runtime_ref: ${targetSha}`,
  ].join("\n");
  const calls = [];
  const command = async (args) => {
    calls.push(args);
    if (args[0] === "run" && args[1] === "list") return JSON.stringify([run]);
    if (args[0] === "run" && args[1] === "view" && args.includes("--log")) return log;
    if (args[0] === "run" && args[1] === "view") return JSON.stringify(run);
    return "";
  };

  const selected = findReleaseRun([run], { releaseId, targetSha });
  assert.equal(selected.databaseId, 123);
  assert.equal(
    checkoutLogContains(log, { repository, path: "course-content", ref: contentSha }),
    true,
  );

  const details = await dispatchAndWait({
    repository,
    workflow: "deploy-vercel.yml",
    ref: "master",
    targetSha,
    releaseId,
    command,
    delay: async () => {},
  });
  assert.equal(details.conclusion, "success");
  assert.deepEqual(calls[0], [
    "workflow",
    "run",
    "deploy-vercel.yml",
    "--repo",
    repository,
    "--ref",
    "master",
    "-f",
    `shared_runtime_ref=${targetSha}`,
    "-f",
    `release_id=${releaseId}`,
  ]);
  assert.ok(calls.some((args) => args[0] === "run" && args[1] === "watch"));
});

test("release smoke contract covers required site routes, assets, admin mode, comments, and exclusions", async () => {
  const smoke = await readProjectFile("scripts/smoke-production-sites.mjs");
  const diagnostics = await readProjectFile("scripts/production-smoke-diagnostics.mjs");
  for (const required of [
    "/docs/intro/",
    "demo-complete.mp4",
    "video-poster.svg",
    "night-escape-stage-layout.svg",
    "/submissions/",
    "/api/admin/mode",
    "text-markup-complete.zip",
    "firestore.googleapis.com",
    "comment-panel",
    "/api/dev/revision/stream/",
    "/api/dev/tutorial-shots/save/",
    "/asset/",
    "/docs/intro/index.mdx",
    "/_meta.ts",
  ]) {
    const source = required === "firestore.googleapis.com" ? diagnostics : smoke;
    assert.ok(source.includes(required), `Production smoke must cover ${required}.`);
  }
  assert.ok(smoke.indexOf("waitForCommentRead()") < smoke.indexOf("await commentButton.click()"));
  assert.ok(smoke.includes('["projectId", "apiKey", "authDomain", "appId"]'));
  assert.ok(smoke.includes('firebaseConfig.projectId === "siw-student-works"'));
  assert.ok(smoke.includes("toHaveText(/\\S/u)"));
  assert.ok(diagnostics.includes('page.on("requestfailed", onRequestFailed)'));
  assert.ok(diagnostics.includes("Programming Firestore request did not start"));
});
