import { spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeNpmPathEnv } from "./verify-precommit-path.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npmCliPath = process.env.npm_execpath;
if (!npmCliPath) throw new Error("Run the Firestore rules test through npm.");
const testMode = process.argv[2] ?? "rules";
if (testMode !== "rules" && testMode !== "browser") {
  throw new Error("Firestore emulator test mode must be rules or browser.");
}

const tempRoot = await mkdtemp(path.join(os.tmpdir(), "course-docs-firestore-rules-"));
const configRoot = path.join(tempRoot, "config");
const appDataRoot = path.join(tempRoot, "app-data");
const safeEnvironmentKeys = new Set([
  "path",
  "java_home",
  "temp",
  "tmp",
  "systemroot",
  "windir",
  "comspec",
  "pathext",
  "processor_architecture",
  "processor_identifier",
  "programfiles",
  "programfiles(x86)",
  "programdata",
  "systemdrive",
  "os",
  "computername",
  "username",
  "userdomain",
  "npm_execpath",
  "npm_node_execpath",
  "npm_config_cache",
]);
const normalizedEnvironment = normalizeNpmPathEnv(process.env);
const env = Object.fromEntries(
  Object.entries(normalizedEnvironment).filter(([key]) =>
    safeEnvironmentKeys.has(key.toLowerCase()),
  ),
);
let playwrightBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
if (playwrightBrowsersPath) {
  try {
    await access(playwrightBrowsersPath);
  } catch {
    playwrightBrowsersPath = undefined;
  }
}
if (!playwrightBrowsersPath && process.platform === "win32") {
  playwrightBrowsersPath = path.join(
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
    "ms-playwright",
  );
}
Object.assign(env, {
  APPDATA: appDataRoot,
  LOCALAPPDATA: appDataRoot,
  HOME: tempRoot,
  USERPROFILE: tempRoot,
  XDG_CONFIG_HOME: configRoot,
  CI: "true",
  FORCE_COLOR: "0",
  FIREBASE_CLI_DISABLE_USAGE_REPORTING: "true",
});
if (playwrightBrowsersPath) env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath;
const debugLogPaths = ["firebase-debug.log", "firestore-debug.log"].map((name) =>
  path.join(projectRoot, name),
);
const preexistingDebugLogs = new Set();
for (const logPath of debugLogPaths) {
  try {
    await access(logPath);
    preexistingDebugLogs.add(logPath);
  } catch {
    // Only remove logs created by this test invocation.
  }
}
const args = [
  npmCliPath,
  "exec",
  "--yes",
  "--allow-scripts=protobufjs@7.6.6,re2@1.27.2",
  "--package=firebase-tools@15.38.1",
  "--",
  "firebase",
  "emulators:exec",
  "--project",
  "demo-course-docs-rules",
  "--only",
  "firestore",
  "--config",
  "firebase.firestore-emulator.json",
  testMode === "browser"
    ? "node scripts/test-submissions-browser.mjs firebase"
    : "node --import tsx --test tests/firestore-rules.test.mjs",
];

let exitCode = 1;
try {
  exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: projectRoot,
      env,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
} finally {
  await rm(tempRoot, { recursive: true, force: true });
  for (const logPath of debugLogPaths) {
    if (!preexistingDebugLogs.has(logPath)) await rm(logPath, { force: true });
  }
}

process.exitCode = exitCode;
