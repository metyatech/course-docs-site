import { randomUUID } from "node:crypto";
import { getAdminFirestore, submissionsPath } from "./firestore";
import {
  jsonNoStore,
  parseMutationBody,
  rejectInvalidMutation,
  requireFirebaseBackend,
  validateSubmissionTarget,
} from "./request";

type SubmissionTarget = { courseId: string; year: string; studentId: string };
type RouteHandlerOptions = {
  isFirebaseBackend?: () => boolean;
  isReadOnly?: () => boolean;
  validateTarget?: (year: unknown, studentId: unknown) => Promise<SubmissionTarget | null>;
};

export const createIntroPostHandler = (
  options: RouteHandlerOptions & {
    saveIntro?: (target: SubmissionTarget, intro: string | null) => Promise<void>;
  } = {},
) => {
  const isFirebaseBackend = options.isFirebaseBackend ?? requireFirebaseBackend;
  const isReadOnly = options.isReadOnly ?? (() => process.env.SUBMISSIONS_READ_ONLY === "true");
  const validateTarget = options.validateTarget ?? validateSubmissionTarget;
  const saveIntro =
    options.saveIntro ??
    (async (target, intro) => {
      await getAdminFirestore()
        .doc(`${submissionsPath(target.courseId, target.year, "intros")}/${target.studentId}`)
        .set({ student_id: target.studentId, intro, updated_at: new Date().toISOString() });
    });

  return async (request: Request) => {
    const forbidden = rejectInvalidMutation(request);
    if (forbidden) return forbidden;
    try {
      if (isReadOnly()) return jsonNoStore({ error: "Submissions are read-only." }, 503);
      if (!isFirebaseBackend())
        return jsonNoStore({ error: "Submissions backend is not enabled." }, 503);
      const body = await parseMutationBody(request);
      if (
        !body ||
        (typeof body.intro !== "string" && body.intro !== null) ||
        (typeof body.intro === "string" && body.intro.length > 400)
      ) {
        return jsonNoStore({ error: "Invalid intro." }, 400);
      }
      const target = await validateTarget(body.year, body.studentId);
      if (!target) return jsonNoStore({ error: "Unknown student or year." }, 404);
      await saveIntro(target, body.intro);
      return jsonNoStore({ ok: true });
    } catch {
      return jsonNoStore({ error: "Failed to save intro." }, 500);
    }
  };
};

export const createCommentPostHandler = (
  options: RouteHandlerOptions & {
    createComment?: (
      target: SubmissionTarget,
      authorName: string | null,
      message: string,
    ) => Promise<{ id: string; createdAt: string }>;
    createId?: () => string;
    now?: () => string;
  } = {},
) => {
  const isFirebaseBackend = options.isFirebaseBackend ?? requireFirebaseBackend;
  const isReadOnly = options.isReadOnly ?? (() => process.env.SUBMISSIONS_READ_ONLY === "true");
  const validateTarget = options.validateTarget ?? validateSubmissionTarget;
  const createId = options.createId ?? randomUUID;
  const now = options.now ?? (() => new Date().toISOString());
  const createComment =
    options.createComment ??
    (async (target, authorName, message) => {
      const id = createId();
      const createdAt = now();
      await getAdminFirestore()
        .doc(`${submissionsPath(target.courseId, target.year, "comments")}/${id}`)
        .create({
          student_id: target.studentId,
          author_name: authorName,
          message,
          created_at: createdAt,
        });
      return { id, createdAt };
    });

  return async (request: Request) => {
    const forbidden = rejectInvalidMutation(request);
    if (forbidden) return forbidden;
    try {
      if (isReadOnly()) return jsonNoStore({ error: "Submissions are read-only." }, 503);
      if (!isFirebaseBackend())
        return jsonNoStore({ error: "Submissions backend is not enabled." }, 503);
      const body = await parseMutationBody(request);
      const name = body?.authorName;
      const message = body?.message;
      if (
        !body ||
        typeof message !== "string" ||
        !message.trim() ||
        message.length > 200 ||
        (name !== null && typeof name !== "string") ||
        (typeof name === "string" && name.length > 40)
      )
        return jsonNoStore({ error: "Invalid comment." }, 400);
      const target = await validateTarget(body.year, body.studentId);
      if (!target) return jsonNoStore({ error: "Unknown student or year." }, 404);
      const comment = await createComment(
        target,
        typeof name === "string" && name.trim() ? name.trim() : null,
        message.trim(),
      );
      return jsonNoStore({ ok: true, ...comment });
    } catch {
      return jsonNoStore({ error: "Failed to post comment." }, 500);
    }
  };
};
