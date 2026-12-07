import { validateFirebaseProjectIds } from "./firebase-credentials";

const COURSE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export type SubmissionsBackend = "supabase" | "firebase";

export const isSubmissionsReadOnly = () => process.env.SUBMISSIONS_READ_ONLY === "true";

export const getSubmissionsCourseId = async () => {
  const { siteConfig } = await import("../../../site.config");
  const repository = (siteConfig.githubRepo ?? "").trim();
  if (!GITHUB_REPO_PATTERN.test(repository))
    throw new Error("Course repository is not configured.");
  const courseId = repository.split("/")[1]?.toLowerCase() ?? "";
  if (!COURSE_ID_PATTERN.test(courseId)) throw new Error("Course identifier is invalid.");
  return courseId;
};

export const getSubmissionsBackend = (): SubmissionsBackend => {
  const backend = (process.env.SUBMISSIONS_BACKEND ?? "supabase").trim();
  if (backend !== "supabase" && backend !== "firebase") {
    throw new Error("SUBMISSIONS_BACKEND must be supabase or firebase.");
  }
  return backend;
};
export const getFirebasePublicConfig = () => {
  const projectId = (process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "").trim();
  validateFirebaseProjectIds(process.env.FIREBASE_PROJECT_ID, projectId);
  const apiKey = (process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? "").trim();
  const authDomain = (process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? "").trim();
  const appId = (process.env.NEXT_PUBLIC_FIREBASE_APP_ID ?? "").trim();
  if (!apiKey || !authDomain || !appId) {
    throw new Error("Firebase public configuration is incomplete.");
  }
  return { projectId, apiKey, authDomain, appId };
};

export const isValidSubmissionPathPart = (value: unknown): value is string =>
  typeof value === "string" && COURSE_ID_PATTERN.test(value);
