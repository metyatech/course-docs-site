import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFirebaseAdminCredential } from "../src/lib/submissions/firebase-credentials.ts";

dotenv.config({ path: [".env.local", ".env"], quiet: true });

const PAGE_SIZE = 500;
const WRITE_BATCH_SIZE = 400;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/u;

const canonical = (value) => JSON.stringify(value, Object.keys(value).sort());
const assertPathPart = (value, label) => {
  if (typeof value !== "string" || !SAFE_ID.test(value)) throw new Error(`Invalid ${label}.`);
  return value;
};

const keyOf = (row) => `${row.year}/${row.id}`;

export const parseRosterUrl = (value) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("A valid HTTPS roster URL is required.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("A valid HTTPS roster URL is required.");
  }
  return url;
};

export const validateRosterIndex = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Roster index is malformed.");
  }
  const yearsValue = value.years;
  if (!yearsValue || typeof yearsValue !== "object" || Array.isArray(yearsValue)) {
    throw new Error("Roster index is malformed.");
  }

  const years = new Map();
  for (const [year, entries] of Object.entries(yearsValue)) {
    if (!SAFE_ID.test(year) || !Array.isArray(entries)) {
      throw new Error("Roster index is malformed.");
    }
    const studentIds = new Set();
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("Roster index is malformed.");
      }
      if (
        typeof entry.studentId !== "string" ||
        !SAFE_ID.test(entry.studentId) ||
        (typeof entry.workPath !== "string" && entry.workPath !== null)
      ) {
        throw new Error("Roster index is malformed.");
      }
      if (studentIds.has(entry.studentId)) {
        throw new Error("Roster index contains duplicate entries.");
      }
      studentIds.add(entry.studentId);
    }
    years.set(year, studentIds);
  }
  return years;
};

export const fetchRosterIndex = async (value, fetchImpl = fetch) => {
  const url = parseRosterUrl(value);
  let response;
  try {
    response = await fetchImpl(url, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error("Roster index request failed.");
  }
  if (!response.ok) throw new Error(`Roster index request failed (${response.status}).`);
  try {
    return await response.json();
  } catch {
    throw new Error("Roster index is malformed.");
  }
};

const validateSourceAgainstRoster = (records, roster) => {
  const matchedStudentYears = new Set();
  for (const record of records) {
    const rosterStudents = roster.get(record.year);
    if (!rosterStudents?.has(record.data.student_id)) {
      throw new Error("Supabase source contains a year or student missing from the roster index.");
    }
    matchedStudentYears.add(`${record.year}/${record.data.student_id}`);
  }
  return {
    roster: {
      years: roster.size,
      students: [...roster.values()].reduce((total, students) => total + students.size, 0),
    },
    matches: {
      intros: records.filter((record) => record.collection === "intros").length,
      comments: records.filter((record) => record.collection === "comments").length,
      students: matchedStudentYears.size,
    },
  };
};

export const normalizeSourceRecords = (intros, comments) => {
  const introKeys = new Set();
  const commentKeys = new Set();
  const normalizedIntros = intros.map((row) => {
    const year = assertPathPart(row.year, "intro year");
    const studentId = assertPathPart(row.student_id, "intro student id");
    if (row.intro !== null && typeof row.intro !== "string")
      throw new Error("Invalid intro value.");
    if (
      row.updated_at !== null &&
      (typeof row.updated_at !== "string" || !Number.isFinite(Date.parse(row.updated_at)))
    )
      throw new Error("Invalid intro timestamp.");
    const key = `${year}/${studentId}`;
    if (introKeys.has(key)) throw new Error("Duplicate intro key in source data.");
    introKeys.add(key);
    return {
      year,
      id: studentId,
      data: { student_id: studentId, intro: row.intro, updated_at: row.updated_at },
    };
  });
  const normalizedComments = comments.map((row) => {
    const year = assertPathPart(row.year, "comment year");
    const id = assertPathPart(row.id, "comment id");
    const studentId = assertPathPart(row.student_id, "comment student id");
    if (row.author_name !== null && typeof row.author_name !== "string")
      throw new Error("Invalid author name.");
    if (typeof row.message !== "string") throw new Error("Invalid comment message.");
    if (typeof row.created_at !== "string" || !Number.isFinite(Date.parse(row.created_at)))
      throw new Error("Invalid comment timestamp.");
    const key = keyOf({ year, id });
    if (commentKeys.has(key)) throw new Error("Duplicate comment id in source data.");
    commentKeys.add(key);
    return {
      year,
      id,
      data: {
        student_id: studentId,
        author_name: row.author_name,
        message: row.message,
        created_at: row.created_at,
      },
    };
  });
  return { intros: normalizedIntros, comments: normalizedComments };
};

export const migrateRecords = async ({
  course,
  source,
  target,
  rosterIndex,
  apply = false,
  verify = false,
  writeSnapshot,
}) => {
  assertPathPart(course, "course id");
  const roster = validateRosterIndex(rosterIndex);
  const sourceRows = await source.readAll({ pageSize: PAGE_SIZE });
  const normalized = normalizeSourceRecords(sourceRows.intros, sourceRows.comments);
  const sourceAll = [
    ...normalized.intros.map((row) => ({ collection: "intros", ...row })),
    ...normalized.comments.map((row) => ({ collection: "comments", ...row })),
  ];
  const rosterSummary = validateSourceAgainstRoster(sourceAll, roster);
  const existing = await target.readCourse(course);
  const sourceKeys = new Set();
  for (const record of sourceAll) {
    const pathKey = `${record.collection}/${record.year}/${record.id}`;
    sourceKeys.add(pathKey);
    const targetRecord = existing.get(pathKey);
    if (targetRecord && canonical(targetRecord) !== canonical(record.data)) {
      throw new Error(
        `Target contains a divergent ${record.collection} record for year ${record.year}.`,
      );
    }
  }
  for (const key of existing.keys()) {
    if (!sourceKeys.has(key))
      throw new Error(
        `Target contains an extra ${key.split("/")[0]} record for year ${key.split("/")[1]}.`,
      );
  }

  const missing = sourceAll.filter(
    (record) => !existing.has(`${record.collection}/${record.year}/${record.id}`),
  );
  if (verify && missing.length)
    throw new Error(`Verification found ${missing.length} missing target records.`);
  if (apply && typeof writeSnapshot !== "function")
    throw new Error("Apply mode requires a protected external snapshot path.");
  if (apply) await writeSnapshot(sourceAll);
  if (apply && missing.length) {
    for (let offset = 0; offset < missing.length; offset += WRITE_BATCH_SIZE) {
      await target.createMany(course, missing.slice(offset, offset + WRITE_BATCH_SIZE));
    }
  }
  const verified = apply ? await target.readCourse(course) : existing;
  if (apply && verified.size !== sourceAll.length)
    throw new Error("Post-write record count does not match source.");
  for (const record of sourceAll) {
    const key = `${record.collection}/${record.year}/${record.id}`;
    if (!verified.has(key) || canonical(verified.get(key)) !== canonical(record.data)) {
      if (apply)
        throw new Error(
          `Post-write verification failed for ${record.collection} records in year ${record.year}.`,
        );
    }
  }
  return {
    mode: apply ? "apply" : verify ? "verify" : "dry-run",
    source: {
      intros: normalized.intros.length,
      comments: normalized.comments.length,
      total: sourceAll.length,
    },
    target: {
      existing: existing.size,
      missing: missing.length,
      verified: apply ? verified.size : null,
    },
    ...rosterSummary,
  };
};

export const makeSupabaseSource = (client) => ({
  readAll: async ({ pageSize }) => {
    const readTable = async (table, columns, sortColumns) => {
      const rows = [];
      for (let offset = 0; ; offset += pageSize) {
        let query = client.from(table).select(columns);
        for (const column of sortColumns) query = query.order(column, { ascending: true });
        const { data, error } = await query.range(offset, offset + pageSize - 1);
        if (error) throw new Error(`Source read failed for ${table} (${error.code ?? "unknown"}).`);
        rows.push(...(data ?? []));
        if ((data ?? []).length < pageSize) return rows;
      }
    };
    const [intros, comments] = await Promise.all([
      readTable("work_intros", "year,student_id,intro,updated_at", ["year", "student_id"]),
      readTable("work_comments", "id,year,student_id,author_name,message,created_at", [
        "year",
        "id",
      ]),
    ]);
    return { intros, comments };
  },
});

export const makeFirestoreTarget = (db) => ({
  readCourse: async (course) => {
    const records = new Map();
    const yearRefs = await db.collection(`courses/${course}/years`).listDocuments();
    for (const yearRef of yearRefs) {
      const year = yearRef.id;
      assertPathPart(year, "target year");
      for (const collection of ["intros", "comments"]) {
        const snapshot = await yearRef.collection(collection).get();
        for (const doc of snapshot.docs) {
          if (records.has(`${collection}/${year}/${doc.id}`))
            throw new Error("Duplicate target document id.");
          records.set(`${collection}/${year}/${assertPathPart(doc.id, "target id")}`, doc.data());
        }
      }
    }
    return records;
  },
  createMany: async (course, records) => {
    const batch = db.batch();
    for (const record of records) {
      const ref = db.doc(
        `courses/${course}/years/${record.year}/${record.collection}/${record.id}`,
      );
      batch.create(ref, record.data);
    }
    await batch.commit();
  },
});

const parseArgs = (args) => {
  const options = {
    apply: false,
    verify: false,
    course: "",
    project: "",
    rosterUrl: "",
    snapshot: "",
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--apply") options.apply = true;
    else if (arg === "--dry-run") options.apply = false;
    else if (arg === "--verify") options.verify = true;
    else if (arg === "--course") options.course = args[++index] ?? "";
    else if (arg === "--project") options.project = args[++index] ?? "";
    else if (arg === "--roster-url") options.rosterUrl = args[++index] ?? "";
    else if (arg === "--snapshot") options.snapshot = args[++index] ?? "";
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
};

const runCli = async () => {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(
      "Usage: npm run migrate:student-works -- --course <course-slug> --project <firebase-project> --roster-url <https-url> [--dry-run|--verify|--apply --snapshot <absolute-path-outside-repository>]",
    );
    console.log(
      "Dry-run is the default. --verify requires an exact match. --apply creates only missing documents after a full divergence check and external snapshot.",
    );
    return;
  }
  if (
    !options.course ||
    !options.project ||
    !options.rosterUrl ||
    (options.apply && !options.snapshot) ||
    (options.apply && options.verify)
  ) {
    throw new Error(
      "--course, --project, and --roster-url are required; --apply also requires --snapshot and cannot be combined with --verify.",
    );
  }
  assertPathPart(options.course, "course id");
  parseRosterUrl(options.rosterUrl);
  const supabaseUrl = (
    process.env.SUPABASE_URL ??
    process.env.NEXT_PUBLIC_SUPABASE_URL ??
    ""
  ).trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
  if (!supabaseUrl || !serviceRoleKey)
    throw new Error("Supabase migration source configuration is missing.");
  const { projectId, credential } = createFirebaseAdminCredential({
    serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT,
    firebaseProjectId: process.env.FIREBASE_PROJECT_ID,
    publicFirebaseProjectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    expectedProjectId: options.project,
    applicationDefaultAllowed: process.env.VERCEL !== "1",
  });
  const existingApp = getApps().find((candidate) => candidate.name === "student-works-migration");
  if (existingApp && existingApp.options.projectId !== projectId) {
    throw new Error("Initialized Firebase app does not match configured project.");
  }
  const app = existingApp ?? initializeApp({ credential, projectId }, "student-works-migration");
  const rosterIndex = await fetchRosterIndex(options.rosterUrl);
  const source = makeSupabaseSource(
    createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } }),
  );
  const target = makeFirestoreTarget(getFirestore(app));
  const writeSnapshot = options.apply
    ? async (records) => {
        const snapshotPath = path.resolve(options.snapshot);
        if (!path.isAbsolute(options.snapshot))
          throw new Error("--snapshot must be an absolute path.");
        const realParent = await realpath(path.dirname(snapshotPath));
        const repoRoot = await realpath(
          path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
        );
        const relative = path.relative(
          repoRoot,
          path.join(realParent, path.basename(snapshotPath)),
        );
        if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
          throw new Error("--snapshot must be outside the repository.");
        }
        const handle = await open(snapshotPath, "wx", 0o600);
        try {
          await handle.writeFile(
            `${JSON.stringify({ version: 1, course: options.course, records }, null, 2)}\n`,
            "utf8",
          );
        } finally {
          await handle.close();
        }
      }
    : undefined;
  const result = await migrateRecords({
    course: options.course,
    source,
    target,
    rosterIndex,
    apply: options.apply,
    verify: options.verify,
    writeSnapshot,
  });
  console.log(JSON.stringify(result));
};

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    const message = error instanceof Error ? error.message : "Migration failed.";
    console.error(message);
    process.exitCode = 1;
  });
}
