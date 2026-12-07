import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, before } from "node:test";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import { collection, doc, getDoc, getDocs, setDoc, updateDoc } from "firebase/firestore";
import { deleteApp, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { makeFirestoreTarget } from "../scripts/migrate-student-works-to-firestore.mjs";
import { deleteFirebaseCommentRecord } from "../src/lib/admin/comment-delete.ts";
import {
  createCommentPostHandler,
  createIntroPostHandler,
} from "../src/lib/submissions/route-handlers.ts";
import { getAdminFirestore } from "../src/lib/submissions/firestore.ts";

const projectId = "demo-course-docs-rules";
let testEnvironment;

before(async () => {
  testEnvironment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: await readFile("firestore.rules", "utf8") },
  });
  await testEnvironment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    await setDoc(doc(firestore, "courses/course-a/years/2025/intros/student-a"), {
      student_id: "student-a",
      intro: "Test fixture",
    });
    await setDoc(doc(firestore, "courses/course-a/years/2025/comments/comment-a"), {
      student_id: "student-a",
      message: "Test fixture",
    });
    await setDoc(doc(firestore, "courses/course-a/years/2025/private/record-a"), {
      value: "test fixture",
    });
  });
});

after(async () => {
  await testEnvironment?.cleanup();
});

test("unauthenticated clients can read only the public intro and comment collections", async () => {
  const firestore = testEnvironment.unauthenticatedContext().firestore();

  await assertSucceeds(getDoc(doc(firestore, "courses/course-a/years/2025/intros/student-a")));
  await assertSucceeds(getDocs(collection(firestore, "courses/course-a/years/2025/intros")));
  await assertSucceeds(getDoc(doc(firestore, "courses/course-a/years/2025/comments/comment-a")));
  await assertSucceeds(getDocs(collection(firestore, "courses/course-a/years/2025/comments")));
  await assertFails(getDoc(doc(firestore, "courses/course-a/years/2025/private/record-a")));
  await assertFails(getDoc(doc(firestore, "courses/course-a/years/2025/unpublished/record-a")));
});

test("clients cannot create or change published intro/comment documents", async () => {
  const firestore = testEnvironment.unauthenticatedContext().firestore();

  await assertFails(
    setDoc(doc(firestore, "courses/course-a/years/2025/intros/student-b"), {
      student_id: "student-b",
      intro: "Client write",
    }),
  );
  await assertFails(
    updateDoc(doc(firestore, "courses/course-a/years/2025/intros/student-a"), {
      intro: "Client update",
    }),
  );
  await assertFails(
    setDoc(doc(firestore, "courses/course-a/years/2025/comments/comment-b"), {
      student_id: "student-a",
      message: "Client write",
    }),
  );
  await assertFails(
    updateDoc(doc(firestore, "courses/course-a/years/2025/comments/comment-a"), {
      message: "Client update",
    }),
  );
  await assertFails(
    setDoc(doc(firestore, "courses/course-a/years/2025/private/record-b"), {
      value: "Client write",
    }),
  );
});

test("migration target discovers a missing year parent through its subcollection", async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? "", /^(127\.0\.0\.1|localhost):\d+$/u);

  const app = initializeApp({ projectId }, "list-documents-contract");
  const firestore = getFirestore(app);
  const course = "course-list-documents-contract";
  const document = firestore.doc("courses/" + course + "/years/2025/intros/student-fixture");

  try {
    await document.set({ student_id: "student-fixture", intro: "Demo fixture" });
    const records = await makeFirestoreTarget(firestore).readCourse(course);
    assert.deepEqual([...records.keys()], ["intros/2025/student-fixture"]);
    assert.deepEqual(records.get("intros/2025/student-fixture"), {
      student_id: "student-fixture",
      intro: "Demo fixture",
    });
  } finally {
    try {
      await document.delete();
    } finally {
      await deleteApp(app);
    }
  }
});

test("Firebase admin comment deletion is scoped to the matching student", async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? "", /^(127\.0\.0\.1|localhost):\d+$/u);
  assert.equal(
    getApps().some((app) => app.name === "admin-comment-delete-emulator-contract"),
    false,
  );

  const app = initializeApp({ projectId }, "admin-comment-delete-emulator-contract");
  const firestore = getFirestore(app);
  const courseId = "course-admin-comment-delete-contract";
  const year = "2025";
  const commentId = "comment-scoped-delete";
  const commentRef = firestore.doc(`courses/${courseId}/years/${year}/comments/${commentId}`);
  const original = {
    student_id: "student-delete-target",
    author_name: "Synthetic fixture",
    message: "Synthetic comment retained on scope mismatch",
    created_at: "2025-01-02T03:04:05.000Z",
    nested: { marker: "preserve-value" },
  };

  try {
    await commentRef.set(original);
    assert.equal(
      await deleteFirebaseCommentRecord(firestore, courseId, commentId, {
        year,
        studentId: original.student_id,
      }),
      true,
    );
    assert.equal((await commentRef.get()).exists, false);

    await commentRef.set(original);
    assert.equal(
      await deleteFirebaseCommentRecord(firestore, courseId, commentId, {
        year,
        studentId: "different-student",
      }),
      false,
    );
    const retained = await commentRef.get();
    assert.equal(retained.exists, true);
    assert.deepEqual(retained.data(), original);

    await commentRef.delete();
    assert.equal(
      await deleteFirebaseCommentRecord(firestore, courseId, commentId, {
        year,
        studentId: original.student_id,
      }),
      false,
    );
    assert.equal((await commentRef.get()).exists, false);
  } finally {
    await commentRef.delete().catch(() => undefined);
    await deleteApp(app);
  }
});

test("Firebase submission API writes intros and comments through the Admin SDK emulator", async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? "", /^(127\.0\.0\.1|localhost):\d+$/u);
  assert.equal(
    getApps().some((app) => app.name === "student-works"),
    false,
  );

  const envValues = {
    FIREBASE_PROJECT_ID: projectId,
    NEXT_PUBLIC_FIREBASE_PROJECT_ID: projectId,
    FIREBASE_SERVICE_ACCOUNT: undefined,
    SUBMISSIONS_BACKEND: "firebase",
    SUBMISSIONS_READ_ONLY: undefined,
    VERCEL: undefined,
  };
  const previous = new Map(Object.keys(envValues).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(envValues)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const target = { courseId: "course-a", year: "2025", studentId: "student-a" };
  const validateTarget = async (year, studentId) =>
    year === target.year && studentId === target.studentId ? target : null;
  const requestFor = (body) =>
    new Request("https://example.test/api/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://example.test",
      },
      body: JSON.stringify(body),
    });
  let introRef;
  let commentRef;
  try {
    const firestore = getAdminFirestore();
    introRef = firestore.doc("courses/course-a/years/2025/intros/student-a");
    const introResponse = await createIntroPostHandler({ validateTarget })(
      requestFor({ year: "2025", studentId: "student-a", intro: "Emulator intro" }),
    );
    assert.equal(introResponse.status, 200);
    assert.equal(introResponse.headers.get("cache-control"), "no-store");
    const introSnapshot = await introRef.get();
    assert.equal(introSnapshot.data()?.student_id, "student-a");
    assert.equal(introSnapshot.data()?.intro, "Emulator intro");
    assert.ok(Number.isFinite(Date.parse(introSnapshot.data()?.updated_at ?? "")));

    const commentResponse = await createCommentPostHandler({ validateTarget })(
      requestFor({
        year: "2025",
        studentId: "student-a",
        authorName: "  Fixture author  ",
        message: "  Emulator comment  ",
      }),
    );
    assert.equal(commentResponse.status, 200);
    const comment = await commentResponse.json();
    assert.equal(comment.ok, true);
    assert.match(comment.id, /^[0-9a-f-]{36}$/u);
    assert.ok(Number.isFinite(Date.parse(comment.createdAt)));
    commentRef = firestore.doc("courses/course-a/years/2025/comments/" + comment.id);
    const commentSnapshot = await commentRef.get();
    assert.deepEqual(commentSnapshot.data(), {
      student_id: "student-a",
      author_name: "Fixture author",
      message: "Emulator comment",
      created_at: comment.createdAt,
    });
  } finally {
    await Promise.all(
      [introRef, commentRef].filter(Boolean).map((ref) => ref.delete().catch(() => undefined)),
    );
    const app = getApps().find((candidate) => candidate.name === "student-works");
    if (app) await deleteApp(app);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
