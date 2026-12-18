import type { Firestore } from "firebase-admin/firestore";
import { getAdminFirestore, submissionsPath } from "../submissions/firestore";
import { getSubmissionsCourseId } from "../submissions/config";

export type DeleteCommentScope = { year: string; studentId: string };
export type FirebaseCommentDelete = (
  commentId: string,
  scope: DeleteCommentScope,
) => Promise<boolean>;

export const deleteFirebaseCommentRecord = async (
  firestore: Firestore,
  courseId: string,
  commentId: string,
  scope: DeleteCommentScope,
): Promise<boolean> => {
  const ref = firestore.doc(`${submissionsPath(courseId, scope.year, "comments")}/${commentId}`);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.data()?.student_id !== scope.studentId) return false;
  await ref.delete();
  return true;
};

const COMMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export type DeleteCommentResult = { ok: true } | { ok: false; error: string; status: number };

export const createAdminCommentDeleteHandler = (
  options: {
    deleteFirebaseComment?: FirebaseCommentDelete;
  } = {},
) => {
  const deleteFirebaseComment =
    options.deleteFirebaseComment ??
    (async (commentId, scope) =>
      deleteFirebaseCommentRecord(
        getAdminFirestore(),
        await getSubmissionsCourseId(),
        commentId,
        scope,
      ));
  return {
    deleteComment: async (
      commentId: string,
      scope: DeleteCommentScope,
    ): Promise<DeleteCommentResult> => {
      if (
        typeof commentId !== "string" ||
        !COMMENT_ID_PATTERN.test(commentId) ||
        !scope ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(scope.year) ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(scope.studentId)
      ) {
        return { ok: false, error: "Invalid comment id", status: 400 };
      }
      try {
        return (await deleteFirebaseComment(commentId, scope))
          ? { ok: true }
          : { ok: false, error: "Comment not found", status: 404 };
      } catch {
        return { ok: false, error: "Failed to delete comment", status: 500 };
      }
    },
  };
};

const defaultHandler = createAdminCommentDeleteHandler();
export const deleteComment = defaultHandler.deleteComment;
