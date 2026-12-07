import { createClient } from "@supabase/supabase-js";
import type { Firestore } from "firebase-admin/firestore";
import { getAdminFirestore, submissionsPath } from "../submissions/firestore";
import { getSubmissionsBackend, getSubmissionsCourseId } from "../submissions/config";

export type AdminSupabaseClient = ReturnType<typeof createClient>;
export type AdminSupabaseFactory = () => AdminSupabaseClient | null;
export type DeleteCommentScope = { year: string; studentId: string };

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

const getDefaultSupabaseFactory = (): AdminSupabaseFactory => () => {
  const url = (process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
};

const COMMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type DeleteCommentResult = { ok: true } | { ok: false; error: string; status: number };

export type CreateAdminCommentDeleteHandlerOptions = {
  createSupabase?: AdminSupabaseFactory;
  deleteFirebaseComment?: (commentId: string, scope: DeleteCommentScope) => Promise<boolean>;
};

export const createAdminCommentDeleteHandler = (
  options: CreateAdminCommentDeleteHandlerOptions = {},
) => {
  const createSupabase = options.createSupabase ?? getDefaultSupabaseFactory();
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
      let backend: string;
      try {
        backend = getSubmissionsBackend();
      } catch {
        return { ok: false, error: "Server not configured", status: 500 };
      }
      if (backend === "firebase") {
        try {
          return (await deleteFirebaseComment(commentId, scope))
            ? { ok: true }
            : { ok: false, error: "Comment not found", status: 404 };
        } catch {
          return { ok: false, error: "Failed to delete comment", status: 500 };
        }
      }
      const supabase = createSupabase();
      if (!supabase) {
        return { ok: false, error: "Server not configured", status: 500 };
      }
      try {
        const { data, error } = await supabase
          .from("work_comments")
          .delete()
          .eq("id", commentId)
          .eq("year", scope.year)
          .eq("student_id", scope.studentId)
          .select("id");
        if (error) {
          return { ok: false, error: "Failed to delete comment", status: 500 };
        }
        if (!data || (Array.isArray(data) && data.length === 0)) {
          return { ok: false, error: "Comment not found", status: 404 };
        }
        return { ok: true };
      } catch {
        return { ok: false, error: "Failed to delete comment", status: 500 };
      }
    },
  };
};

// Default singleton for use by the route
const defaultHandler = createAdminCommentDeleteHandler();
export const deleteComment = defaultHandler.deleteComment;

// Keep getAdminSupabase for tests
export const getAdminSupabase = getDefaultSupabaseFactory();
