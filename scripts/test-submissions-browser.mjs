import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { cert, deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { normalizeNpmPathEnv } from "./verify-precommit-path.mjs";
import { createSyntheticStudentWorks } from "./synthetic-student-works-fixture.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npmCliPath = process.env.npm_execpath;
const mode = process.argv[2];
const isFirestore = mode === "firebase";
if (!npmCliPath || !["supabase", "firebase"].includes(mode)) {
  throw new Error("Run this script through its npm test command with a supported backend mode.");
}

const projectId = "demo-course-docs-rules";
const emulatorPort = 8085;
const fixtureSource = path.resolve(projectRoot, "tests", "fixtures", "optional-goals");
const emulatorAddress = process.env.FIRESTORE_EMULATOR_HOST ?? "";
const emulatorMatch = /^(127\.0\.0\.1|localhost|\[::1\]):(\d+)$/iu.exec(emulatorAddress);
if (
  isFirestore &&
  (process.env.GCLOUD_PROJECT !== projectId ||
    !emulatorMatch ||
    Number(emulatorMatch[2]) !== emulatorPort)
) {
  throw new Error(
    "Firestore browser tests require the demo project and loopback emulator port 8085.",
  );
}

const safeEnvironmentKeys = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "SYSTEMDRIVE",
  "OS",
  "JAVA_HOME",
  "TEMP",
  "TMP",
  "npm_execpath",
  "npm_node_execpath",
  "npm_config_cache",
  "PLAYWRIGHT_BROWSERS_PATH",
];
const selectedEnvironment = Object.fromEntries(
  safeEnvironmentKeys
    .filter((key) => Object.hasOwn(process.env, key))
    .map((key) => [key, process.env[key]]),
);
const baseEnvironment = normalizeNpmPathEnv(selectedEnvironment);
const tempRoot = await mkdtemp(path.join(os.tmpdir(), "course-docs-submissions-browser-"));
const privateUserNpmConfig = path.join(tempRoot, "user.npmrc");
const privateGlobalNpmConfig = path.join(tempRoot, "global.npmrc");
await writeFile(privateUserNpmConfig, "", { flag: "wx" });
await writeFile(privateGlobalNpmConfig, "", { flag: "wx" });

Object.assign(baseEnvironment, {
  npm_config_userconfig: privateUserNpmConfig,
  npm_config_globalconfig: privateGlobalNpmConfig,
  COURSE_CONTENT_SOURCE: fixtureSource,
  COURSE_DOCS_NEXT_DIST_DIR: ".next",
  E2E_DOCS_INTRO_PATH: "/docs",
  E2E_SUBMISSIONS_PATH: "/submissions",
  E2E_ENABLE_SUBMISSIONS: "true",
  NEXT_TELEMETRY_DISABLED: "1",
  CI: "true",
  FORCE_COLOR: "0",
});

const syntheticAccount = (() => {
  if (!isFirestore) return undefined;
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    type: "service_account",
    project_id: projectId,
    private_key_id: "synthetic-browser-test-key",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    client_email: "synthetic-browser-test@demo-course-docs-rules.iam.gserviceaccount.com",
    client_id: "1234567890",
  };
})();

const configureBackend = (backendMode, readOnly) => {
  const env = { ...baseEnvironment };
  env.SUBMISSIONS_BACKEND = isFirestore ? "firebase" : "supabase";
  env.SUBMISSIONS_READ_ONLY = String(readOnly);
  if (isFirestore) {
    env.FIRESTORE_EMULATOR_HOST =
      emulatorMatch[1].toLowerCase() === "localhost"
        ? `127.0.0.1:${emulatorPort}`
        : emulatorAddress;
    env.GCLOUD_PROJECT = projectId;
    env.GOOGLE_CLOUD_PROJECT = projectId;
    env.FIREBASE_PROJECT_ID = projectId;
    env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = projectId;
    env.NEXT_PUBLIC_FIREBASE_API_KEY = "synthetic-browser-test-key";
    env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN = "localhost";
    env.NEXT_PUBLIC_FIREBASE_APP_ID = "1:1234567890:web:synthetic";
    env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify(syntheticAccount);
    env.VERCEL = "1";
  } else {
    env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase-fixture.invalid";
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "synthetic-browser-test-anon-key";
  }
  if (backendMode === "supabase-smoke") {
    env.E2E_SUBMISSIONS_READ_ONLY_FIXTURE = "true";
  }
  return env;
};

const runProcess = (command, args, env, label) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      env,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`${label} exited with code ${code ?? "null"}${signal ? ` (${signal})` : ""}.`),
        );
    });
  });

const runNpm = (args, env, label) =>
  runProcess(process.execPath, [npmCliPath, ...args], env, label);

const openFreeLoopbackPort = async () => {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Unable to reserve a loopback port.");
  const port = address.port;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
};

const waitForServer = async (child, url, expectedReadOnly) => {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 60_000) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Next production server exited before ready (${child.exitCode ?? child.signalCode}).`,
      );
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) {
        const config = await response.json();
        if (
          config.backend !== (isFirestore ? "firebase" : "supabase") ||
          config.courseId !== "optional-goals" ||
          config.readOnly !== expectedReadOnly
        ) {
          throw new Error("Production submissions config did not match the synthetic test mode.");
        }
        return;
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Production submissions config"))
        throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Next production server did not become ready within 60 seconds.");
};

const stopServer = async (child) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Owned Next production server did not stop after SIGTERM.")),
      10_000,
    );
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
};

const runProductionBrowser = async (backendMode, readOnly, specPath) => {
  const env = configureBackend(backendMode, readOnly);
  const port = await openFreeLoopbackPort();
  const baseURL = `http://127.0.0.1:${port}`;
  env.E2E_BASE_URL = baseURL;
  env.E2E_FIRESTORE_MODE = backendMode;
  const nextCli = path.join(projectRoot, "node_modules", "next", "dist", "bin", "next");
  const server = spawn(
    process.execPath,
    [nextCli, "start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: projectRoot,
      env,
      stdio: "inherit",
      windowsHide: true,
    },
  );
  try {
    await waitForServer(server, `${baseURL}/api/submissions/config`, readOnly);
    const args = [
      "scripts/run-playwright.mjs",
      "test",
      "-c",
      "tests/e2e/submissions-production.config.mjs",
      specPath,
      "--workers=1",
    ];
    await runProcess(process.execPath, args, env, "Production browser test");
  } finally {
    await stopServer(server);
  }
};

const cleanup = async () => {
  const errors = [];
  if (adminApp) {
    try {
      await deleteApp(adminApp);
    } catch (error) {
      errors.push(error);
    }
  }
  if (studentWorksFixture) {
    try {
      await studentWorksFixture.cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    await rm(tempRoot, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  }
  return errors;
};

const createEmulatorAdmin = () => {
  const app = initializeApp(
    { credential: cert(syntheticAccount), projectId },
    `submission-browser-${Date.now()}`,
  );
  return { app, db: getFirestore(app) };
};

const seedEmulator = async (db) => {
  const records = [
    [
      "courses/optional-goals/years/2025/intros/student-fixture",
      {
        student_id: "student-fixture",
        intro: "Synthetic introduction seeded in the Firestore emulator.",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    [
      "courses/optional-goals/years/2025/comments/comment-seed",
      {
        student_id: "student-fixture",
        author_name: "Synthetic author",
        message: "Synthetic comment seeded in the Firestore emulator.",
        created_at: "2026-01-02T00:00:00.000Z",
      },
    ],
    [
      "courses/optional-goals/years/2024/intros/student-fixture",
      {
        student_id: "student-fixture",
        intro: "Out-of-year sentinel that must stay hidden.",
        updated_at: "2025-01-01T00:00:00.000Z",
      },
    ],
    [
      "courses/other-course/years/2025/intros/student-fixture",
      {
        student_id: "student-fixture",
        intro: "Other-course sentinel that must stay hidden.",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    ],
  ];
  for (const [documentPath] of records) {
    if ((await db.doc(documentPath).get()).exists) {
      throw new Error("Firestore emulator already contains a synthetic browser-test document.");
    }
  }
  const batch = db.batch();
  for (const [documentPath, value] of records) batch.set(db.doc(documentPath), value);
  await batch.commit();
};

const assertWrittenData = async (db) => {
  const intro = await db.doc("courses/optional-goals/years/2025/intros/student-fixture").get();
  const comments = await db.collection("courses/optional-goals/years/2025/comments").get();
  const otherYear = await db.doc("courses/optional-goals/years/2024/intros/student-fixture").get();
  const otherCourse = await db.doc("courses/other-course/years/2025/intros/student-fixture").get();
  if (
    intro.data()?.intro !== "Synthetic introduction updated through Firebase API." ||
    comments.size !== 2 ||
    !comments.docs.some(
      (entry) =>
        entry.data().message === "Synthetic browser comment created through the same-origin API.",
    ) ||
    otherYear.data()?.intro !== "Out-of-year sentinel that must stay hidden." ||
    otherCourse.data()?.intro !== "Other-course sentinel that must stay hidden."
  ) {
    throw new Error(
      "Firebase browser writes or course/year isolation did not match the expected synthetic state.",
    );
  }
};

const assertReadOnlyData = async (db) => {
  const intro = await db.doc("courses/optional-goals/years/2025/intros/student-fixture").get();
  const comments = await db.collection("courses/optional-goals/years/2025/comments").get();
  if (
    intro.data()?.intro !== "Synthetic introduction updated through Firebase API." ||
    comments.size !== 2 ||
    !comments.docs.some(
      (entry) =>
        entry.data().message === "Synthetic browser comment created through the same-origin API.",
    )
  ) {
    throw new Error("Read-only browser requests changed Firestore emulator data.");
  }
};

let studentWorksFixture;
let adminApp;
let failure;
try {
  await runNpm(["run", "sync:content"], baseEnvironment, "Synthetic content sync");
  studentWorksFixture = await createSyntheticStudentWorks(projectRoot);

  if (isFirestore) {
    const admin = createEmulatorAdmin();
    adminApp = admin.app;
    await seedEmulator(admin.db);
  }

  const buildEnv = configureBackend(isFirestore ? "firebase" : "supabase-smoke", true);
  delete buildEnv.FIREBASE_SERVICE_ACCOUNT;
  await runNpm(["run", "build"], buildEnv, "Production build");

  if (isFirestore) {
    const admin = getFirestore(adminApp);
    await runProductionBrowser("writable", false, "tests/e2e/firestore-submissions.spec.cjs");
    await assertWrittenData(admin);
    await runProductionBrowser("read-only", true, "tests/e2e/firestore-submissions.spec.cjs");
    await assertReadOnlyData(admin);
  } else {
    await runProductionBrowser("supabase-smoke", true, "tests/e2e/course-docs-smoke.spec.cjs");
  }
} catch (error) {
  failure = error;
} finally {
  const cleanupErrors = await cleanup();
  if (cleanupErrors.length > 0) {
    failure = failure
      ? new AggregateError(
          [failure, ...cleanupErrors],
          "Browser verification and owned-resource cleanup failed.",
        )
      : new AggregateError(
          cleanupErrors,
          "Owned browser-test resources could not be fully cleaned up.",
        );
  }
}

if (failure) throw failure;
