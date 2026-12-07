import { NextResponse } from "next/server";
import {
  getFirebasePublicConfig,
  getSubmissionsBackend,
  getSubmissionsCourseId,
  isSubmissionsReadOnly,
} from "../../../../lib/submissions/config";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const backend = getSubmissionsBackend();
    const courseId = await getSubmissionsCourseId();
    const firebase = backend === "firebase" ? getFirebasePublicConfig() : undefined;
    return NextResponse.json(
      { backend, courseId, firebase, readOnly: isSubmissionsReadOnly() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { error: "Submissions are not configured." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
