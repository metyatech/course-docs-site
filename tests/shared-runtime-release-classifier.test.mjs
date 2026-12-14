import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifySharedRuntimeRelease,
  parseRawDiff,
  RELEASE_SCOPE_REASONS,
} from "../scripts/classify-shared-runtime-release.mjs";

const git = (cwd, args, options = {}) => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: options.encoding ?? "utf8",
    input: options.input,
    maxBuffer: 8 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr?.toString() ?? "no diagnostic"}`);
  }
  return result.stdout.toString().trim();
};
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const createTemporaryRepository = async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "shared-runtime-release-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  git(cwd, ["init", "--quiet"]);
  git(cwd, ["config", "user.name", "Release classifier test"]);
  git(cwd, ["config", "user.email", "release-classifier@example.test"]);
  await fs.writeFile(path.join(cwd, "README.md"), "starting guide\n");
  await fs.mkdir(path.join(cwd, "docs"), { recursive: true });
  await fs.writeFile(path.join(cwd, "docs", "learning-system.md"), "starting examples\n");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "--quiet", "-m", "baseline"]);
  return { cwd, baseSha: git(cwd, ["rev-parse", "HEAD"]) };
};

const commitChanges = (cwd, message, { allowEmpty = false } = {}) => {
  git(cwd, ["add", "-A"]);
  return commitIndex(cwd, message, { allowEmpty });
};

const commitIndex = (cwd, message, { allowEmpty = false } = {}) => {
  git(cwd, ["commit", "--quiet", ...(allowEmpty ? ["--allow-empty"] : []), "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
};

const classify = (cwd, baseSha, targetSha, overrides = {}) =>
  classifySharedRuntimeRelease({
    baseSha,
    targetSha,
    eventName: "workflow_run",
    cwd,
    ...overrides,
  });

const rawRecord = (options = {}) => {
  const {
    oldMode = "100644",
    newMode = "100644",
    oldSha = "a".repeat(40),
    newSha = "b".repeat(40),
    status = "M",
    pathname = "README.md",
  } = options;
  return Buffer.concat([
    Buffer.from(`:${oldMode} ${newMode} ${oldSha} ${newSha} ${status}\0`, "ascii"),
    Buffer.isBuffer(pathname) ? pathname : Buffer.from(pathname, "utf8"),
    Buffer.from("\0"),
  ]);
};

test("manual dispatch always selects the full release path", () => {
  const decision = classifySharedRuntimeRelease({
    eventName: "workflow_dispatch",
    baseSha: "invalid",
    targetSha: "invalid",
    gitRunner: () => assert.fail("Manual scope must not invoke the diff classifier."),
  });
  assert.deepEqual(decision, {
    releaseRequired: true,
    reason: RELEASE_SCOPE_REASONS.manual,
  });
});

test("the CLI emits explicit workflow outputs for manual releases", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "shared-runtime-release-output-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const outputPath = path.join(cwd, "github-output.txt");
  await fs.writeFile(outputPath, "");
  const scriptPath = path.join(projectRoot, "scripts", "classify-shared-runtime-release.mjs");
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputPath,
      PREVIOUS_SHA: "invalid",
      RELEASE_EVENT_NAME: "workflow_dispatch",
      TARGET_SHA: "invalid",
    },
    shell: false,
    windowsHide: true,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await fs.readFile(outputPath, "utf8"),
    `release_required=true\nreason=${RELEASE_SCOPE_REASONS.manual}\n`,
  );
});

test("administrative edits, additions, and deletions are classified from the net diff", async (t) => {
  const { cwd, baseSha } = await createTemporaryRepository(t);
  await fs.writeFile(path.join(cwd, "README.md"), "updated guide\n");
  await fs.writeFile(path.join(cwd, "docs", "tutorial-shot-editor.md"), "reference\n");
  await fs.rm(path.join(cwd, "docs", "learning-system.md"));
  const targetSha = commitChanges(cwd, "administrative-only edits");

  assert.deepEqual(classify(cwd, baseSha, targetSha), {
    releaseRequired: false,
    reason: RELEASE_SCOPE_REASONS.administrative,
  });
});

test("every reviewed administrative allowlist path accepts content changes", async (t) => {
  const administrativePaths = [
    "AGENTS.md",
    "CLAUDE.md",
    "README.md",
    "CONTRIBUTING.md",
    "CODE_OF_CONDUCT.md",
    "CHANGELOG.md",
    "docs/content-quality-boundary.md",
    "docs/monorepo-architecture.md",
    "docs/tutorial-shot-editor.md",
    "docs/learning-system.md",
    "docs/learning-system-v2/README.md",
    "docs/learning-system-v2/box-model-reference.md",
    "docs/learning-system-v2/implementation-architecture.md",
    "docs/learning-system-v2/javascript-dom-reference.md",
    "docs/learning-system-v2/research-basis.md",
    "docs/learning-system-v2/schema.md",
    "docs/learning-system-v2/static-v2-pilot.md",
    "docs/learning-system-v2/unreal-procedure-reference.md",
  ];
  assert.equal(administrativePaths.length, 18);

  const { cwd } = await createTemporaryRepository(t);
  for (const pathname of administrativePaths) {
    const fullPath = path.join(cwd, pathname);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, "reviewed administrative baseline\n");
  }
  const baseSha = commitChanges(cwd, "create reviewed administrative allowlist");

  for (const pathname of administrativePaths) {
    await fs.writeFile(path.join(cwd, pathname), "updated reviewed administrative content\n");
  }
  const targetSha = commitChanges(cwd, "edit every reviewed administrative path");

  assert.deepEqual(classify(cwd, baseSha, targetSha), {
    releaseRequired: false,
    reason: RELEASE_SCOPE_REASONS.administrative,
  });
});

test("empty net diffs between distinct commits are skipped", async (t) => {
  const { cwd, baseSha } = await createTemporaryRepository(t);
  const targetSha = commitChanges(cwd, "empty commit", { allowEmpty: true });

  assert.notEqual(targetSha, baseSha);
  const diffArgs = [];
  const runner = (args, gitCwd) => {
    if (args[0] === "diff") diffArgs.push(...args);
    return spawnSync("git", args, { cwd: gitCwd, encoding: null, shell: false, windowsHide: true });
  };
  assert.deepEqual(classify(cwd, baseSha, targetSha, { gitRunner: runner }), {
    releaseRequired: false,
    reason: RELEASE_SCOPE_REASONS.empty,
  });
  assert.deepEqual(diffArgs, [
    "diff",
    "--raw",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-abbrev",
    baseSha,
    targetSha,
    "--",
  ]);
});

test("runtime-only and mixed changes require release even after a later admin-only commit", async (t) => {
  const { cwd, baseSha } = await createTemporaryRepository(t);
  await fs.mkdir(path.join(cwd, "src"), { recursive: true });
  await fs.writeFile(path.join(cwd, "src", "runtime.mjs"), "export const value = 1;\n");
  const runtimeSha = commitChanges(cwd, "runtime change");
  assert.equal(classify(cwd, baseSha, runtimeSha).releaseRequired, true);

  await fs.writeFile(path.join(cwd, "README.md"), "later guide edit\n");
  const targetSha = commitChanges(cwd, "later administrative edit");
  assert.equal(classify(cwd, baseSha, targetSha).releaseRequired, true);
  assert.deepEqual(classify(cwd, runtimeSha, targetSha), {
    releaseRequired: false,
    reason: RELEASE_SCOPE_REASONS.administrative,
  });
});

test("a fully reverted runtime change has an empty net diff", async (t) => {
  const { cwd, baseSha } = await createTemporaryRepository(t);
  await fs.mkdir(path.join(cwd, "src"), { recursive: true });
  await fs.writeFile(path.join(cwd, "src", "runtime.mjs"), "export const value = 1;\n");
  const changedSha = commitChanges(cwd, "temporary runtime change");
  await fs.rm(path.join(cwd, "src", "runtime.mjs"));
  const revertedSha = commitChanges(cwd, "revert runtime change");

  assert.notEqual(changedSha, revertedSha);
  assert.deepEqual(classify(cwd, baseSha, revertedSha), {
    releaseRequired: false,
    reason: RELEASE_SCOPE_REASONS.empty,
  });
});

test("reviewed docs examples are allowed but newly added docs paths require release", async (t) => {
  const { cwd, baseSha } = await createTemporaryRepository(t);
  await fs.writeFile(path.join(cwd, "docs", "learning-system.md"), "changed tested examples\n");
  const examplesSha = commitChanges(cwd, "edit platform test examples");
  await fs.writeFile(path.join(cwd, "docs", "new-guide.md"), "unreviewed docs path\n");
  const newDocsSha = commitChanges(cwd, "add an unreviewed document");

  assert.deepEqual(classify(cwd, baseSha, examplesSha), {
    releaseRequired: false,
    reason: RELEASE_SCOPE_REASONS.administrative,
  });
  assert.equal(classify(cwd, baseSha, newDocsSha).releaseRequired, true);
});

test("package, lock, and workflow changes require release", async (t) => {
  const { cwd, baseSha } = await createTemporaryRepository(t);
  await fs.mkdir(path.join(cwd, ".github", "workflows"), { recursive: true });
  await fs.writeFile(path.join(cwd, "package.json"), "{}\n");
  await fs.writeFile(path.join(cwd, "package-lock.json"), "{}\n");
  await fs.writeFile(
    path.join(cwd, ".github", "workflows", "release-shared-runtime.yml"),
    "name: changed workflow\n",
  );
  const targetSha = commitChanges(cwd, "change package and workflow inputs");

  assert.equal(classify(cwd, baseSha, targetSha).releaseRequired, true);
});

test("renames into and out of the administrative allowlist require release", async (t) => {
  const first = await createTemporaryRepository(t);
  await fs.rename(path.join(first.cwd, "README.md"), path.join(first.cwd, "docs", "new-guide.md"));
  const movedOutSha = commitChanges(
    first.cwd,
    "move an administrative document to an unknown path",
  );
  assert.equal(classify(first.cwd, first.baseSha, movedOutSha).releaseRequired, true);

  const second = await createTemporaryRepository(t);
  await fs.writeFile(path.join(second.cwd, "docs", "outside.md"), "unknown document\n");
  const withUnknownSha = commitChanges(second.cwd, "add unknown document");
  await fs.rename(
    path.join(second.cwd, "docs", "outside.md"),
    path.join(second.cwd, "CHANGELOG.md"),
  );
  const movedInSha = commitChanges(second.cwd, "move unknown document into allowlist");
  assert.equal(classify(second.cwd, withUnknownSha, movedInSha).releaseRequired, true);
});

test("executable, symlink, type-change, and submodule modes fail closed", async (t) => {
  const executable = await createTemporaryRepository(t);
  git(executable.cwd, ["update-index", "--chmod=+x", "README.md"]);
  const executableSha = commitIndex(executable.cwd, "make an administrative file executable");
  assert.equal(classify(executable.cwd, executable.baseSha, executableSha).releaseRequired, true);

  const typeChange = await createTemporaryRepository(t);
  const blobSha = git(typeChange.cwd, ["rev-parse", `${typeChange.baseSha}:README.md`]);
  git(typeChange.cwd, ["update-index", "--cacheinfo", `120000,${blobSha},README.md`]);
  const symlinkSha = commitIndex(typeChange.cwd, "change an administrative file to a symlink");
  assert.equal(classify(typeChange.cwd, typeChange.baseSha, symlinkSha).releaseRequired, true);

  const gitlink = await createTemporaryRepository(t);
  git(gitlink.cwd, [
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${gitlink.baseSha},vendor/module`,
  ]);
  const gitlinkSha = commitIndex(gitlink.cwd, "add a gitlink");
  assert.equal(classify(gitlink.cwd, gitlink.baseSha, gitlinkSha).releaseRequired, true);
});

test("non-ASCII and literal-backslash paths do not match normalized allowlist entries", async (t) => {
  const { cwd, baseSha } = await createTemporaryRepository(t);
  await fs.writeFile(path.join(cwd, "docs", "説明.md"), "reference\n");
  const targetSha = commitChanges(cwd, "add non-ASCII unreviewed path");
  assert.equal(classify(cwd, baseSha, targetSha).releaseRequired, true);

  const raw = rawRecord({ pathname: "docs\\monorepo-architecture.md" });
  const runner = (args, gitCwd) =>
    args[0] === "diff"
      ? { status: 0, stdout: raw, error: null }
      : spawnSync("git", args, { cwd: gitCwd, encoding: null, shell: false, windowsHide: true });
  assert.equal(classify(cwd, baseSha, targetSha, { gitRunner: runner }).releaseRequired, true);
});

test("malformed raw records, invalid UTF-8, and unsupported modes are rejected", () => {
  const malformed = [
    Buffer.from(":100644 100644 bad bad M\0README.md\0"),
    rawRecord({ newSha: "a".repeat(40) }),
    rawRecord({ oldMode: "100644", newMode: "100755" }),
    rawRecord({ oldMode: "100644", newMode: "120000", status: "T" }),
    rawRecord({ oldMode: "000000", newMode: "160000", oldSha: "0".repeat(40), status: "A" }),
    rawRecord({ status: "R100" }),
    rawRecord({ pathname: Buffer.from([0xff, 0xfe]) }),
    rawRecord().subarray(0, -1),
  ];
  const sha256Record = rawRecord({
    oldSha: "a".repeat(64),
    newSha: "b".repeat(64),
  });

  for (const output of malformed) {
    assert.deepEqual(parseRawDiff(output), { valid: false, paths: [] });
  }
  assert.deepEqual(parseRawDiff(Buffer.alloc(0)), { valid: true, paths: [] });
  assert.deepEqual(parseRawDiff(sha256Record), { valid: true, paths: ["README.md"] });
});

test("a SHA-256 Git repository is classified using its native commit and blob IDs", async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "shared-runtime-release-sha256-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const init = spawnSync("git", ["init", "--quiet", "--object-format=sha256"], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (init.status !== 0) {
    t.skip("The installed Git does not support SHA-256 repositories.");
    return;
  }
  git(cwd, ["config", "user.name", "Release classifier test"]);
  git(cwd, ["config", "user.email", "release-classifier@example.test"]);
  await fs.writeFile(path.join(cwd, "README.md"), "starting guide\n");
  git(cwd, ["add", "README.md"]);
  git(cwd, ["commit", "--quiet", "-m", "baseline"]);
  const baseSha = git(cwd, ["rev-parse", "HEAD"]);
  assert.equal(baseSha.length, 64);

  await fs.writeFile(path.join(cwd, "README.md"), "updated guide\n");
  const targetSha = commitChanges(cwd, "administrative edit");
  assert.equal(targetSha.length, 64);
  assert.deepEqual(classify(cwd, baseSha, targetSha), {
    releaseRequired: false,
    reason: RELEASE_SCOPE_REASONS.administrative,
  });
});

test("diff retrieval and parsing failures select the full release path", async (t) => {
  const { cwd, baseSha } = await createTemporaryRepository(t);
  await fs.writeFile(path.join(cwd, "README.md"), "updated guide\n");
  const targetSha = commitChanges(cwd, "administrative edit");

  for (const diffResult of [
    { status: 1, stdout: Buffer.alloc(0), error: null },
    { status: null, stdout: Buffer.alloc(4), error: new Error("output limit") },
    { status: 0, stdout: Buffer.from("malformed\0"), error: null },
  ]) {
    const runner = (args, gitCwd) =>
      args[0] === "diff"
        ? diffResult
        : spawnSync("git", args, { cwd: gitCwd, encoding: null, shell: false, windowsHide: true });
    assert.deepEqual(classify(cwd, baseSha, targetSha, { gitRunner: runner }), {
      releaseRequired: true,
      reason: RELEASE_SCOPE_REASONS.uncertain,
    });
  }
});

test("invalid refs and non-ancestor endpoints fail instead of being skipped", async (t) => {
  const { cwd, baseSha } = await createTemporaryRepository(t);
  const childSha = commitChanges(cwd, "child commit", { allowEmpty: true });

  assert.throws(
    () => classify(cwd, "f".repeat(40), childSha),
    /production-runtime commit is not present/u,
  );
  assert.throws(() => classify(cwd, childSha, baseSha), /production-runtime is not an ancestor/u);
});
