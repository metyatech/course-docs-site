import assert from "node:assert/strict";
import test from "node:test";
import {
  createAdminCommentDeleteHandler,
  deleteFirebaseCommentRecord,
} from "../src/lib/admin/comment-delete.ts";

const validScope = { year: "2025", studentId: "student-a" };

test("Firebase comment delete checks the requested year and student before deleting", async () => {
  const deleted = [];
  const firestore = {
    doc(path) {
      return {
        async get() {
          return { exists: true, data: () => ({ student_id: "student-a" }) };
        },
        async delete() {
          deleted.push(path);
        },
      };
    },
  };
  assert.equal(
    await deleteFirebaseCommentRecord(firestore, "course-one", "comment-1", validScope),
    true,
  );
  assert.deepEqual(deleted, ["courses/course-one/years/2025/comments/comment-1"]);
});

test("Firebase comment delete does not delete a record owned by another student", async () => {
  let deleted = false;
  const firestore = {
    doc() {
      return {
        async get() {
          return { exists: true, data: () => ({ student_id: "student-b" }) };
        },
        async delete() {
          deleted = true;
        },
      };
    },
  };
  assert.equal(
    await deleteFirebaseCommentRecord(firestore, "course-one", "comment-1", validScope),
    false,
  );
  assert.equal(deleted, false);
});

test("delete handler validates IDs, reports missing records, and sanitizes backend failures", async () => {
  const missing = createAdminCommentDeleteHandler({ deleteFirebaseComment: async () => false });
  assert.deepEqual(await missing.deleteComment("comment-1", validScope), {
    ok: false,
    error: "Comment not found",
    status: 404,
  });
  assert.equal((await missing.deleteComment("bad id", validScope)).status, 400);

  const failure = createAdminCommentDeleteHandler({
    deleteFirebaseComment: async () => {
      throw new Error("private Firebase credential");
    },
  });
  assert.deepEqual(await failure.deleteComment("comment-1", validScope), {
    ok: false,
    error: "Failed to delete comment",
    status: 500,
  });
});
