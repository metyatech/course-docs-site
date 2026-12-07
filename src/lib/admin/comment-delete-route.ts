import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import {
  getAdminSessionCookieName,
  getAdminSessionSecret,
  isAdminSessionValid as isAdminSessionValidImpl,
} from "./session";
import { isSameOriginMutation } from "./same-origin";
import { deleteComment } from "./comment-delete";
import { validateSubmissionTarget } from "../submissions/request";

const NO_STORE = "no-store";

export type GetCookieValue = () => Promise<string | undefined> | string | undefined;

export type IsAdminSessionValidFn = (
  value: string | null | undefined,
) => Promise<boolean> | boolean;

export type IsAdminCommentModerationEnabled = () => Promise<boolean> | boolean;

export type IsSameOriginMutationFn = (request: Request) => boolean;

export type DeleteCommentFn = (
  commentId: string,
  scope: { year: string; studentId: string },
) => Promise<{ ok: true } | { ok: false; error: string; status: number }>;

export type IsValidCommentScopeFn = (year: unknown, studentId: unknown) => Promise<boolean>;
export type IsSubmissionsReadOnlyFn = () => boolean;

export type CreateAdminCommentDeleteRouteOptions = {
  isSameOriginMutation?: IsSameOriginMutationFn;
  getCookieValue?: GetCookieValue;
  isAdminSessionValid?: IsAdminSessionValidFn;
  isAdminCommentModerationEnabled?: IsAdminCommentModerationEnabled;
  deleteComment?: DeleteCommentFn;
  isValidScope?: IsValidCommentScopeFn;
  isReadOnly?: IsSubmissionsReadOnlyFn;
};

const json = (body: unknown, init: ResponseInit = {}): Response => {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", NO_STORE);
  return response;
};

const defaultGetCookieValue: GetCookieValue = async () => {
  const store = await cookies();
  return store.get(getAdminSessionCookieName())?.value;
};

const defaultIsAdminCommentModerationEnabled: IsAdminCommentModerationEnabled = async () => {
  const adminMode = await import("../admin-mode");
  return adminMode.hasAdminCommentModeration();
};

export type AdminCommentDeleteAuthorizationOptions = {
  isAdminModeConfigured?: () => boolean;
};

/**
 * Testable helper that combines the configured-check and the cookie check.
 * Returns true only when admin mode is fully configured (token + 32-byte
 * secret + admin capability) AND the supplied session cookie is valid.
 *
 * The optional `options.isAdminModeConfigured` injection exists so tests
 * can exercise the success path without needing a real admin-capable site
 * config. Production callers (and the route factory default) use the real
 * `isAdminModeConfigured`.
 */
export const isAdminAuthorizedForCommentDelete = async (
  cookieValue: string | null | undefined,
  options: AdminCommentDeleteAuthorizationOptions = {},
): Promise<boolean> => {
  const configured =
    options.isAdminModeConfigured ??
    (async () => {
      const adminMode = await import("../admin-mode");
      return adminMode.isAdminModeConfigured();
    });

  return (
    (await configured()) &&
    (await isAdminSessionValidImpl(cookieValue ?? undefined, getAdminSessionSecret()))
  );
};

export const createAdminCommentDeleteRoute = (
  options: CreateAdminCommentDeleteRouteOptions = {},
) => {
  const isSameOrigin = options.isSameOriginMutation ?? isSameOriginMutation;
  const getCookieValue = options.getCookieValue ?? defaultGetCookieValue;
  const isSessionValid = options.isAdminSessionValid ?? isAdminAuthorizedForCommentDelete;
  const isAdminCommentModerationEnabledFn =
    options.isAdminCommentModerationEnabled ?? defaultIsAdminCommentModerationEnabled;
  const deleteCommentFn = options.deleteComment ?? deleteComment;
  const isValidScope =
    options.isValidScope ??
    (async (year, studentId) => Boolean(await validateSubmissionTarget(year, studentId)));
  const isReadOnly = options.isReadOnly ?? (() => process.env.SUBMISSIONS_READ_ONLY === "true");

  return async function DELETE(
    request: Request,
    context: { params: Promise<{ id: string }> },
  ): Promise<Response> {
    if (!isSameOrigin(request)) {
      return json({ error: "Forbidden" }, { status: 403 });
    }

    if (isReadOnly()) {
      return json({ error: "Submissions are read-only" }, { status: 503 });
    }

    const cookieValue = await getCookieValue();
    const enabled = await isSessionValid(cookieValue ?? undefined);
    if (!enabled) {
      return json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!(await isAdminCommentModerationEnabledFn())) {
      return json({ error: "Comment moderation is not enabled for this site" }, { status: 403 });
    }

    const resolvedParams = await context.params;
    const commentId = resolvedParams?.id ?? "";
    const url = new URL(request.url);
    const year = url.searchParams.get("year");
    const studentId = url.searchParams.get("studentId");
    let validScope = false;
    try {
      validScope = Boolean(year && studentId && (await isValidScope(year, studentId)));
    } catch {
      return json({ error: "Failed to delete comment" }, { status: 500 });
    }
    if (!year || !studentId || !validScope) {
      return json({ error: "Invalid comment scope" }, { status: 400 });
    }

    let result: Awaited<ReturnType<DeleteCommentFn>>;
    try {
      result = await deleteCommentFn(commentId, { year, studentId });
    } catch {
      return json({ error: "Failed to delete comment" }, { status: 500 });
    }
    if (!result.ok) {
      return json({ error: result.error }, { status: result.status });
    }

    return json({ ok: true });
  };
};
