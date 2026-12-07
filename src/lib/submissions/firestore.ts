import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { createFirebaseAdminCredential } from "./firebase-credentials";

export const getAdminFirestore = () => {
  const existing = getApps().find((candidate) => candidate.name === "student-works");
  const { projectId, credential } = createFirebaseAdminCredential({
    serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT,
    firebaseProjectId: process.env.FIREBASE_PROJECT_ID,
    publicFirebaseProjectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    applicationDefaultAllowed: process.env.VERCEL !== "1",
  });
  if (existing) {
    if (existing.options.projectId !== projectId) {
      throw new Error("Initialized Firebase app does not match configured project.");
    }
    return getFirestore(existing);
  }
  const app = initializeApp({ credential, projectId }, "student-works");
  return getFirestore(app);
};

export const submissionsPath = (
  courseId: string,
  year: string,
  collectionName: "intros" | "comments",
) => `courses/${courseId}/years/${year}/${collectionName}`;
