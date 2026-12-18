import { NextResponse } from "next/server";
import { getStudentWorksData } from "@metyatech/course-docs-platform/submissions";
import {
  getFirebasePublicConfig,
  getSubmissionsCourseId,
  isValidSubmissionPathPart,
} from "./config";
import { isSameOriginMutation } from "../admin/same-origin";

export const MAX_REQUEST_BYTES = 16_384;

export const jsonNoStore = (body: unknown, status = 200) => {
  const response = NextResponse.json(body, { status });
  response.headers.set("Cache-Control", "no-store");
  return response;
};

export const validateSubmissionTarget = async (year: unknown, studentId: unknown) => {
  if (!isValidSubmissionPathPart(year) || !isValidSubmissionPathPart(studentId)) return null;
  const data = await getStudentWorksData();
  if (!Object.prototype.hasOwnProperty.call(data.years, year)) return null;
  if (!data.years[year]?.some((work) => work.studentId === studentId)) return null;
  return { courseId: await getSubmissionsCourseId(), year, studentId };
};

export const parseMutationBody = async (
  request: Request,
): Promise<Record<string, unknown> | null> => {
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > MAX_REQUEST_BYTES) return null;
  try {
    if (!request.body) return null;
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_REQUEST_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const body: unknown = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

export const rejectInvalidMutation = (request: Request) =>
  !isSameOriginMutation(request) ? jsonNoStore({ error: "Forbidden" }, 403) : null;

export const requireFirebaseBackend = () => {
  try {
    getFirebasePublicConfig();
    return true;
  } catch {
    return false;
  }
};
