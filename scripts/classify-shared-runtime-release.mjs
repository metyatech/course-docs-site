import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";

export const RELEASE_SCOPE_REASONS = Object.freeze({
  manual: "manual workflow dispatch requires full release",
  empty: "empty net diff from production-runtime to target",
  administrative: "all net changes are reviewed administrative files",
  delivery: "runtime or unreviewed net changes require release",
  uncertain: "diff unavailable or malformed; full release required",
});

const ADMINISTRATIVE_PATHS = new Set([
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
]);

const SHA_PATTERN = /^(?:[a-f\d]{40}|[a-f\d]{64})$/u;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const runGit = (args, cwd) =>
  spawnSync("git", args, {
    cwd,
    encoding: null,
    maxBuffer: MAX_DIFF_BYTES,
    shell: false,
    windowsHide: true,
  });

const isZeroObjectId = (objectId) => /^0+$/u.test(objectId);

const splitNulRecords = (buffer) => {
  if (buffer.length === 0) return [];
  if (buffer.at(-1) !== 0) return null;

  const records = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0) {
      records.push(buffer.subarray(start, index));
      start = index + 1;
    }
  }
  return records;
};

const isSupportedRawRecord = (header, pathname) => {
  if (!header.every((byte) => byte <= 0x7f)) return false;

  const match =
    /^:([0-7]{6}) ([0-7]{6}) ([a-f\d]{40}|[a-f\d]{64}) ([a-f\d]{40}|[a-f\d]{64}) ([A-Z])$/u.exec(
      header.toString("ascii"),
    );
  if (!match) return false;

  let decodedPath;
  try {
    decodedPath = utf8Decoder.decode(pathname);
  } catch {
    return false;
  }
  if (decodedPath.length === 0) return false;

  const [, oldMode, newMode, oldObjectId, newObjectId, status] = match;
  if (oldObjectId.length !== newObjectId.length) return false;

  if (status === "A") {
    return (
      oldMode === "000000" &&
      newMode === "100644" &&
      isZeroObjectId(oldObjectId) &&
      !isZeroObjectId(newObjectId)
    );
  }
  if (status === "M") {
    return (
      oldMode === "100644" &&
      newMode === "100644" &&
      !isZeroObjectId(oldObjectId) &&
      !isZeroObjectId(newObjectId) &&
      oldObjectId !== newObjectId
    );
  }
  if (status === "D") {
    return (
      oldMode === "100644" &&
      newMode === "000000" &&
      !isZeroObjectId(oldObjectId) &&
      isZeroObjectId(newObjectId)
    );
  }
  return false;
};

export const parseRawDiff = (output) => {
  if (!Buffer.isBuffer(output)) return { valid: false, paths: [] };
  const records = splitNulRecords(output);
  if (!records || records.length % 2 !== 0) return { valid: false, paths: [] };

  const paths = [];
  for (let index = 0; index < records.length; index += 2) {
    const header = records[index];
    const pathname = records[index + 1];
    if (!isSupportedRawRecord(header, pathname)) return { valid: false, paths: [] };

    try {
      paths.push(utf8Decoder.decode(pathname));
    } catch {
      return { valid: false, paths: [] };
    }
  }

  return { valid: true, paths };
};

const assertCommitExists = (sha, label, cwd, gitRunner) => {
  const result = gitRunner(["cat-file", "-e", `${sha}^{commit}`], cwd);
  if (result.error || result.status !== 0) {
    throw new Error(`${label} commit is not present in the checked-out history.`);
  }
};

export const classifySharedRuntimeRelease = ({
  baseSha,
  targetSha,
  eventName,
  cwd = process.cwd(),
  gitRunner = runGit,
}) => {
  if (eventName === "workflow_dispatch") {
    return { releaseRequired: true, reason: RELEASE_SCOPE_REASONS.manual };
  }

  if (eventName !== "workflow_run") {
    return { releaseRequired: true, reason: RELEASE_SCOPE_REASONS.delivery };
  }
  if (!SHA_PATTERN.test(baseSha ?? "") || !SHA_PATTERN.test(targetSha ?? "")) {
    throw new Error("Release comparison endpoints must be full commit SHAs.");
  }

  assertCommitExists(baseSha, "production-runtime", cwd, gitRunner);
  assertCommitExists(targetSha, "Release target", cwd, gitRunner);

  const ancestry = gitRunner(["merge-base", "--is-ancestor", baseSha, targetSha], cwd);
  if (ancestry.error || ancestry.status !== 0) {
    throw new Error("production-runtime is not an ancestor of the release target.");
  }

  let diff;
  try {
    diff = gitRunner(
      [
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
      ],
      cwd,
    );
  } catch {
    return { releaseRequired: true, reason: RELEASE_SCOPE_REASONS.uncertain };
  }
  if (diff.error || diff.status !== 0 || !Buffer.isBuffer(diff.stdout)) {
    return { releaseRequired: true, reason: RELEASE_SCOPE_REASONS.uncertain };
  }

  let parsed;
  try {
    parsed = parseRawDiff(diff.stdout);
  } catch {
    return { releaseRequired: true, reason: RELEASE_SCOPE_REASONS.uncertain };
  }
  if (!parsed.valid) return { releaseRequired: true, reason: RELEASE_SCOPE_REASONS.uncertain };
  if (parsed.paths.length === 0) {
    return { releaseRequired: false, reason: RELEASE_SCOPE_REASONS.empty };
  }
  if (parsed.paths.every((pathname) => ADMINISTRATIVE_PATHS.has(pathname))) {
    return { releaseRequired: false, reason: RELEASE_SCOPE_REASONS.administrative };
  }
  return { releaseRequired: true, reason: RELEASE_SCOPE_REASONS.delivery };
};

const main = () => {
  const decision = classifySharedRuntimeRelease({
    baseSha: process.env.PREVIOUS_SHA,
    targetSha: process.env.TARGET_SHA,
    eventName: process.env.RELEASE_EVENT_NAME,
  });
  const output = `release_required=${decision.releaseRequired}\nreason=${decision.reason}\n`;
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, output, "utf8");
  } else {
    process.stdout.write(JSON.stringify(decision));
  }
};

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    main();
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Release scope check failed."}\n`,
    );
    process.exitCode = 1;
  }
}
