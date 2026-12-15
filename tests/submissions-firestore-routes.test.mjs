import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createCommentPostHandler,
  createIntroPostHandler,
} from "../src/lib/submissions/route-handlers.ts";
import { getFirebasePublicConfig, isSubmissionsReadOnly } from "../src/lib/submissions/config.ts";
import { readSubmissionsBackendConfig } from "../packages/platform/src/submissions/submissions-backend.ts";
import { getAdminFirestore } from "../src/lib/submissions/firestore.ts";
import {
  getSubmissionsCollectionPath,
  sortCommentsNewestFirst,
  subscribeToSubmissionRows,
} from "../packages/platform/src/submissions/firebase-client.ts";

const target = { courseId: "course-one", year: "2025", studentId: "student-a" };
const requestFor = (body, origin = "https://example.test") =>
  new Request("https://example.test/api/submissions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const validateKnownStudent = async (year, studentId) =>
  year === target.year && studentId === target.studentId ? target : null;
const withEnv = (values, run) => {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

test("Firebase-only setup examples and package manifests contain no Supabase configuration", async () => {
  const root = new URL("../", import.meta.url);
  const [envExample, rootManifest, platformManifest, lockfile] = await Promise.all([
    readFile(new URL(".env.example", root), "utf8"),
    readFile(new URL("package.json", root), "utf8"),
    readFile(new URL("packages/platform/package.json", root), "utf8"),
    readFile(new URL("package-lock.json", root), "utf8"),
  ]);

  assert.doesNotMatch(envExample, /SUBMISSIONS_BACKEND|SUPABASE_/u);
  for (const manifest of [rootManifest, platformManifest, lockfile]) {
    assert.doesNotMatch(manifest, /@supabase\//u);
  }
});

test("read-only deployment setting is opt-in and accepts the documented true value", () => {
  withEnv({ SUBMISSIONS_READ_ONLY: undefined }, () => assert.equal(isSubmissionsReadOnly(), false));
  withEnv({ SUBMISSIONS_READ_ONLY: "true" }, () => assert.equal(isSubmissionsReadOnly(), true));
});

test("intro route accepts exact scope, preserves null clears, and never accepts a client course id", async () => {
  const saved = [];
  const handler = createIntroPostHandler({
    isFirebaseBackend: () => true,
    validateTarget: validateKnownStudent,
    saveIntro: async (...args) => saved.push(args),
  });
  const response = await handler(
    requestFor({ year: "2025", studentId: "student-a", courseId: "other-course", intro: null }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(saved, [[target, null]]);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("intro route rejects unknown year/student, invalid types, and text above 400 characters", async () => {
  const handler = createIntroPostHandler({
    isFirebaseBackend: () => true,
    validateTarget: validateKnownStudent,
    saveIntro: async () => assert.fail("must not write"),
  });
  assert.equal(
    (await handler(requestFor({ year: "2024", studentId: "student-a", intro: "x" }))).status,
    404,
  );
  assert.equal(
    (await handler(requestFor({ year: "2025", studentId: "student-a", intro: 1 }))).status,
    400,
  );
  assert.equal(
    (await handler(requestFor({ year: "2025", studentId: "student-a", intro: "x".repeat(401) })))
      .status,
    400,
  );
});

test("intro route rejects cross-origin writes before any mutation", async () => {
  let writes = 0;
  const handler = createIntroPostHandler({
    isFirebaseBackend: () => true,
    validateTarget: validateKnownStudent,
    saveIntro: async () => {
      writes += 1;
    },
  });
  assert.equal(
    (await handler(requestFor({ year: "2025", studentId: "student-a", intro: "x" }))).status,
    200,
  );
  assert.equal(
    (
      await handler(
        requestFor({ year: "2025", studentId: "student-a", intro: "x" }, "https://attacker.test"),
      )
    ).status,
    403,
  );
  assert.equal(writes, 1);
});

test("read-only maintenance mode blocks intro saves and comment posts without cache", async () => {
  let writes = 0;
  const options = {
    isFirebaseBackend: () => true,
    isReadOnly: () => true,
    validateTarget: validateKnownStudent,
    saveIntro: async () => {
      writes += 1;
    },
    createComment: async () => {
      writes += 1;
      return { id: "unused", createdAt: "unused" };
    },
  };
  const intro = await createIntroPostHandler(options)(
    requestFor({ year: "2025", studentId: "student-a", intro: "text" }),
  );
  const comment = await createCommentPostHandler(options)(
    requestFor({ year: "2025", studentId: "student-a", authorName: null, message: "text" }),
  );
  for (const response of [intro, comment]) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(writes, 0);
});

test("comment route preserves anonymous names and returns the stable created ID and timestamp", async () => {
  const created = [];
  const handler = createCommentPostHandler({
    isFirebaseBackend: () => true,
    validateTarget: validateKnownStudent,
    createComment: async (...args) => {
      created.push(args);
      return { id: "comment-1", createdAt: "2025-04-01T00:00:00.000Z" };
    },
  });
  const response = await handler(
    requestFor({ year: "2025", studentId: "student-a", authorName: "  ", message: "感想" }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(created, [[target, null, "感想"]]);
  assert.deepEqual(await response.json(), {
    ok: true,
    id: "comment-1",
    createdAt: "2025-04-01T00:00:00.000Z",
  });
});

test("comment route enforces roster, name/message limits, and rejects blank or malformed input", async () => {
  const handler = createCommentPostHandler({
    isFirebaseBackend: () => true,
    validateTarget: validateKnownStudent,
    createComment: async () => assert.fail("must not write"),
  });
  assert.equal(
    (
      await handler(
        requestFor({ year: "2025", studentId: "unknown", authorName: null, message: "ok" }),
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await handler(
        requestFor({ year: "2025", studentId: "student-a", authorName: null, message: "  " }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await handler(
        requestFor({
          year: "2025",
          studentId: "student-a",
          authorName: "n".repeat(41),
          message: "ok",
        }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await handler(
        requestFor({
          year: "2025",
          studentId: "student-a",
          authorName: null,
          message: "x".repeat(201),
        }),
      )
    ).status,
    400,
  );
  assert.equal((await handler(requestFor("{"))).status, 400);
});

test("comment route rejects oversized request bodies and backend/config write failures without leaking details", async () => {
  const noWrite = createCommentPostHandler({
    isFirebaseBackend: () => true,
    validateTarget: validateKnownStudent,
    createComment: async () => assert.fail("must not write"),
  });
  const oversized = await noWrite(
    new Request("https://example.test/api/submissions", {
      method: "POST",
      body: " ".repeat(16_385),
    }),
  );
  assert.equal(oversized.status, 400);

  const failing = createCommentPostHandler({
    isFirebaseBackend: () => true,
    validateTarget: validateKnownStudent,
    createComment: async () => {
      throw new Error("private credential or student content");
    },
  });
  const response = await failing(
    requestFor({ year: "2025", studentId: "student-a", authorName: null, message: "ok" }),
  );
  assert.equal(response.status, 500);
  assert.equal((await response.text()).includes("private credential"), false);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("Firestore comment snapshots sort newest first without changing stored timestamp strings", () => {
  const rows = [
    { id: "older", created_at: "2024-01-01T00:00:00.000Z" },
    { id: "newer", created_at: "2025-01-01T00:00:00.000Z" },
  ];
  assert.deepEqual(
    sortCommentsNewestFirst(rows).map((row) => row.id),
    ["newer", "older"],
  );
  assert.equal(rows[1].created_at, "2025-01-01T00:00:00.000Z");
});

test("Firebase-only config returns only public Firebase settings and requires complete config", () => {
  const config = withEnv(
    {
      FIREBASE_PROJECT_ID: "project-one",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "project-one",
      NEXT_PUBLIC_FIREBASE_API_KEY: "public-key",
      NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "project-one.firebaseapp.com",
      NEXT_PUBLIC_FIREBASE_APP_ID: "app-id",
      FIREBASE_PRIVATE_KEY: "must-not-be-returned",
    },
    () => getFirebasePublicConfig(),
  );
  assert.deepEqual(config, {
    projectId: "project-one",
    apiKey: "public-key",
    authDomain: "project-one.firebaseapp.com",
    appId: "app-id",
  });
  assert.equal(JSON.stringify(config).includes("must-not-be-returned"), false);
  assert.throws(
    () =>
      withEnv(
        {
          FIREBASE_PROJECT_ID: "project-one",
          NEXT_PUBLIC_FIREBASE_PROJECT_ID: "project-one",
          NEXT_PUBLIC_FIREBASE_API_KEY: undefined,
          NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: undefined,
          NEXT_PUBLIC_FIREBASE_APP_ID: undefined,
        },
        () => getFirebasePublicConfig(),
      ),
    /configuration is incomplete/u,
  );
});

test("submissions config route exposes Firebase as a literal backend identifier", async () => {
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../src/app/api/submissions/config/route.ts", import.meta.url), "utf8"),
  );
  assert.match(source, /backend:\s*"firebase"/u);
  assert.doesNotMatch(source, /SUBMISSIONS_BACKEND|supabase/iu);
});

test("browser config accepts only the complete Firebase contract", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          backend: "firebase",
          courseId: "course-one",
          readOnly: false,
          firebase: {
            projectId: "demo-course-docs-rules",
            apiKey: "synthetic-key",
            authDomain: "localhost",
            appId: "synthetic-app",
          },
        }),
        { status: 200 },
      );
    assert.equal((await readSubmissionsBackendConfig()).backend, "firebase");

    for (const invalid of [
      { backend: "supabase", courseId: "course-one", readOnly: false },
      {
        backend: "firebase",
        courseId: "course-one",
        readOnly: false,
        firebase: { projectId: "wrong!", apiKey: "key", authDomain: "localhost", appId: "app" },
      },
      {
        backend: "firebase",
        courseId: "course-one",
        readOnly: false,
        firebase: {
          projectId: "demo-course-docs-rules",
          apiKey: "",
          authDomain: "localhost",
          appId: "app",
        },
      },
    ]) {
      globalThis.fetch = async () => new Response(JSON.stringify(invalid), { status: 200 });
      await assert.rejects(readSubmissionsBackendConfig());
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Firebase Admin requires matching server project configuration before ADC use", () => {
  assert.throws(
    () =>
      withEnv(
        { NEXT_PUBLIC_FIREBASE_PROJECT_ID: "project-one", FIREBASE_PROJECT_ID: undefined },
        () => getAdminFirestore(),
      ),
    /missing or mismatched/u,
  );
  assert.throws(
    () =>
      withEnv(
        { NEXT_PUBLIC_FIREBASE_PROJECT_ID: "project-one", FIREBASE_PROJECT_ID: "project-two" },
        () => getAdminFirestore(),
      ),
    /missing or mismatched/u,
  );
});

test("Firestore collection path isolates both course and year and rejects traversal", () => {
  const firstCourse = getSubmissionsCollectionPath("course-one", "2025", "comments");
  const otherCourse = getSubmissionsCollectionPath("course-two", "2025", "comments");
  const otherYear = getSubmissionsCollectionPath("course-one", "2024", "comments");
  assert.notEqual(firstCourse, otherCourse);
  assert.notEqual(firstCourse, otherYear);
  assert.throws(
    () => getSubmissionsCollectionPath("../course", "2025", "comments"),
    /Invalid submissions path/u,
  );
});

test("year snapshots wait for both collections, filter roster, update, unsubscribe, and ignore stale events", () => {
  const listeners = new Map();
  const removed = [];
  const updates = [];
  const errors = [];
  const unsubscribe = subscribeToSubmissionRows(
    "course-one",
    "2025",
    new Set(["student-a"]),
    (data) => updates.push(data),
    (error) => errors.push(error),
    (path, onRows, onError) => {
      listeners.set(path, { onRows, onError });
      return () => removed.push(path);
    },
  );
  const introPath = "courses/course-one/years/2025/intros";
  const commentPath = "courses/course-one/years/2025/comments";
  listeners.get(introPath).onRows([
    { id: "student-a", student_id: "student-a", intro: "紹介文" },
    { id: "student-b", student_id: "student-b", intro: "別年度外の学生" },
  ]);
  assert.equal(updates.length, 0);
  listeners.get(commentPath).onRows([
    {
      id: "old",
      student_id: "student-a",
      author_name: null,
      message: "old",
      created_at: "2024-01-01T00:00:00.000Z",
    },
    {
      id: "new",
      student_id: "student-a",
      author_name: "name",
      message: "new",
      created_at: "2025-01-01T00:00:00.000Z",
    },
    {
      id: "other",
      student_id: "student-b",
      author_name: null,
      message: "hidden",
      created_at: "2025-01-01T00:00:00.000Z",
    },
  ]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].intros["student-a"], "紹介文");
  assert.deepEqual(
    updates[0].comments["student-a"].map((comment) => comment.id),
    ["new", "old"],
  );
  listeners.get(commentPath).onRows([
    {
      id: "newest",
      student_id: "student-a",
      author_name: null,
      message: "newest",
      created_at: "2026-01-01T00:00:00.000Z",
    },
  ]);
  assert.equal(updates.length, 2);
  unsubscribe();
  assert.deepEqual(removed.sort(), [introPath, commentPath].sort());
  listeners.get(introPath).onRows([{ id: "student-a", student_id: "student-a", intro: "stale" }]);
  assert.equal(updates.length, 2);
  listeners.get(commentPath).onError(new Error("offline"));
  assert.equal(errors.length, 1);
});

test("Firebase public config rejects a server/public project ID mismatch", () => {
  assert.throws(
    () =>
      withEnv(
        {
          FIREBASE_PROJECT_ID: "project-two",
          NEXT_PUBLIC_FIREBASE_PROJECT_ID: "project-one",
          NEXT_PUBLIC_FIREBASE_API_KEY: "public-key",
          NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "project-one.firebaseapp.com",
          NEXT_PUBLIC_FIREBASE_APP_ID: "app-id",
        },
        () => getFirebasePublicConfig(),
      ),
    /missing or mismatched/u,
  );
});
