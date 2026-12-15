import { NextResponse } from "next/server";
import {
  getFirebasePublicConfig,
  getSubmissionsCourseId,
  isSubmissionsReadOnly,
} from "../../../../lib/submissions/config";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const courseId = await getSubmissionsCourseId();
    const firebase = getFirebasePublicConfig();
    return NextResponse.json(
      { backend: "firebase", courseId, firebase, readOnly: isSubmissionsReadOnly() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { error: "Submissions are not configured." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
