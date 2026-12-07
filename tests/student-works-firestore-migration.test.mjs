import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchRosterIndex,
  makeSupabaseSource,
  migrateRecords,
  normalizeSourceRecords,
  parseRosterUrl,
  validateRosterIndex,
} from "../scripts/migrate-student-works-to-firestore.mjs";

const rosterIndex = {
  years: {
    2024: [{ studentId: "student-a", workPath: "works/student-a.mdx" }],
    2025: [{ studentId: "student-a", workPath: "works/student-a.mdx" }],
  },
};

const migrate = (options) => migrateRecords({ rosterIndex, ...options });

const sourceRows = {
  intros: [
    { year: "2025", student_id: "student-a", intro: null, updated_at: null },
    {
      year: "2024",
      student_id: "student-a",
      intro: "紹介文",
      updated_at: "2024-04-01T00:00:00.000Z",
    },
  ],
  comments: [
    {
      id: "legacy-comment-1",
      year: "2025",
      student_id: "student-a",
      author_name: null,
      message: "匿名コメント",
      created_at: "2025-04-01T12:00:00.000Z",
    },
  ],
};

const makeTarget = (initial = new Map(), afterWrite = true) => {
  const records = new Map(initial);
  let writes = 0;
  return {
    records,
    get writes() {
      return writes;
    },
    async readCourse() {
      return new Map(records);
    },
    async createMany(course, batch) {
      writes += 1;
      for (const record of batch) {
        const key = `${record.collection}/${record.year}/${record.id}`;
        if (records.has(key)) throw new Error("create conflict");
        records.set(key, record.data);
      }
      if (!afterWrite) throw new Error("simulated response loss after committed batch");
    },
  };
};

test("dry-run reads and compares source and target without writes", async () => {
  const target = makeTarget();
  const result = await migrate({
    course: "programming-course-docs",
    source: { readAll: async () => sourceRows },
    target,
  });
  assert.equal(target.writes, 0);
  assert.deepEqual(result.source, { intros: 2, comments: 1, total: 3 });
  assert.deepEqual(result.target, { existing: 0, missing: 3, verified: null });
});

test("normalization preserves null values, legacy IDs, and exact timestamps", () => {
  const rows = normalizeSourceRecords(sourceRows.intros, sourceRows.comments);
  assert.equal(rows.intros[0].data.intro, null);
  assert.equal(rows.intros[0].data.updated_at, null);
  assert.equal(rows.comments[0].id, "legacy-comment-1");
  assert.equal(rows.comments[0].data.created_at, "2025-04-01T12:00:00.000Z");
});

test("roster URL and index must be secure and structurally valid", async () => {
  assert.throws(() => parseRosterUrl("http://example.test/index.json"), /HTTPS roster/u);
  assert.throws(
    () => validateRosterIndex({ years: { 2025: [{ studentId: "bad/id" }] } }),
    /malformed/u,
  );
  const fetched = await fetchRosterIndex("https://example.test/index.json", async () => ({
    ok: true,
    json: async () => rosterIndex,
  }));
  assert.deepEqual([...validateRosterIndex(fetched).keys()], ["2024", "2025"]);
});

test("roster validation rejects missing years and unmatched students before reads or writes", async () => {
  let targetReads = 0;
  let snapshots = 0;
  const target = {
    async readCourse() {
      targetReads += 1;
      return new Map();
    },
    async createMany() {
      assert.fail("must not write");
    },
  };
  const source = { readAll: async () => sourceRows };
  await assert.rejects(
    migrateRecords({
      course: "programming-course-docs",
      source,
      target,
      rosterIndex: { years: { 2025: rosterIndex.years["2025"] } },
      apply: true,
      writeSnapshot: async () => {
        snapshots += 1;
      },
    }),
    /missing from the roster/u,
  );
  await assert.rejects(
    migrateRecords({
      course: "programming-course-docs",
      source: {
        readAll: async () => ({
          intros: [{ ...sourceRows.intros[0], student_id: "unknown" }],
          comments: [],
        }),
      },
      target,
      rosterIndex,
    }),
    /missing from the roster/u,
  );
  assert.equal(targetReads, 0);
  assert.equal(snapshots, 0);
});

test("Supabase source paginates every table until a short page", async () => {
  const calls = [];
  const rowsByTable = { work_intros: sourceRows.intros, work_comments: sourceRows.comments };
  const client = {
    from(table) {
      const query = {
        table,
        from: 0,
        to: 0,
        order() {
          return this;
        },
        select() {
          return this;
        },
        range(from, to) {
          this.from = from;
          this.to = to;
          return this;
        },
        then(resolve) {
          calls.push({ table, from: this.from, to: this.to });
          const rows = rowsByTable[table].slice(this.from, this.to + 1);
          resolve({ data: rows, error: null });
        },
      };
      return query;
    },
  };
  const result = await makeSupabaseSource(client).readAll({ pageSize: 1 });
  assert.equal(result.intros.length, 2);
  assert.equal(result.comments.length, 1);
  assert.deepEqual(
    calls.map(({ table, from }) => `${table}:${from}`).sort(),
    [
      "work_comments:0",
      "work_comments:1",
      "work_intros:0",
      "work_intros:1",
      "work_intros:2",
    ].sort(),
  );
});

test("duplicate source keys and IDs fail closed", () => {
  assert.throws(
    () => normalizeSourceRecords([...sourceRows.intros, sourceRows.intros[0]], []),
    /Duplicate intro/u,
  );
  assert.throws(
    () => normalizeSourceRecords([], [sourceRows.comments[0], sourceRows.comments[0]]),
    /Duplicate comment id/u,
  );
});

test("unsafe path components and ambiguous source timestamps fail closed", () => {
  assert.throws(
    () => normalizeSourceRecords([{ ...sourceRows.intros[0], student_id: "../other" }], []),
    /Invalid intro student id/u,
  );
  assert.throws(
    () =>
      normalizeSourceRecords([], [{ ...sourceRows.comments[0], created_at: "not-a-timestamp" }]),
    /Invalid comment timestamp/u,
  );
});

test("target divergence and extras fail without overwrites", async () => {
  const divergent = makeTarget(
    new Map([
      ["intros/2025/student-a", { student_id: "student-a", intro: "different", updated_at: null }],
    ]),
  );
  await assert.rejects(
    migrate({
      course: "programming-course-docs",
      source: { readAll: async () => sourceRows },
      target: divergent,
      apply: true,
      writeSnapshot: async () => {},
    }),
    /Target contains a divergent/u,
  );
  assert.equal(divergent.writes, 0);

  const extra = makeTarget(new Map([["comments/2025/extra", { message: "extra" }]]));
  await assert.rejects(
    migrate({
      course: "programming-course-docs",
      source: { readAll: async () => sourceRows },
      target: extra,
    }),
    /Target contains an extra/u,
  );
  assert.equal(extra.writes, 0);
});

test("apply verifies exact target records and identical replay is idempotent", async () => {
  const target = makeTarget();
  const first = await migrate({
    course: "programming-course-docs",
    source: { readAll: async () => sourceRows },
    target,
    apply: true,
    writeSnapshot: async () => {},
  });
  const replay = await migrate({
    course: "programming-course-docs",
    source: { readAll: async () => sourceRows },
    target,
    apply: true,
    writeSnapshot: async () => {},
  });
  assert.equal(first.target.verified, 3);
  assert.equal(replay.target.missing, 0);
  assert.equal(target.writes, 1);
});

test("a partially committed batch can be safely resumed without rewriting prior docs", async () => {
  const partialTarget = makeTarget(new Map(), false);
  await assert.rejects(
    migrate({
      course: "programming-course-docs",
      source: { readAll: async () => sourceRows },
      target: partialTarget,
      apply: true,
      writeSnapshot: async () => {},
    }),
    /simulated response loss/u,
  );
  const resumed = makeTarget(partialTarget.records);
  const result = await migrate({
    course: "programming-course-docs",
    source: { readAll: async () => sourceRows },
    target: resumed,
    apply: true,
    writeSnapshot: async () => {},
  });
  assert.equal(result.target.missing, 0);
  assert.equal(result.target.verified, 3);
  assert.equal(resumed.writes, 0);
});

test("a later failed batch leaves an exact partial target that apply resumes safely", async () => {
  const comments = Array.from({ length: 405 }, (_, index) => ({
    id: `legacy-${index}`,
    year: "2025",
    student_id: "student-a",
    author_name: null,
    message: `message ${index}`,
    created_at: "2025-04-01T12:00:00.000Z",
  }));
  const records = new Map();
  let batches = 0;
  const target = {
    async readCourse() {
      return new Map(records);
    },
    async createMany(course, batch) {
      batches += 1;
      if (batches === 2) throw new Error("second batch unavailable");
      for (const record of batch)
        records.set(`${record.collection}/${record.year}/${record.id}`, record.data);
    },
  };
  const source = { readAll: async () => ({ intros: [], comments }) };
  await assert.rejects(
    migrate({
      course: "programming-course-docs",
      source,
      target,
      apply: true,
      writeSnapshot: async () => {},
    }),
    /second batch unavailable/u,
  );
  assert.equal(records.size, 400);
  const resumeTarget = {
    async readCourse() {
      return new Map(records);
    },
    async createMany(course, batch) {
      for (const record of batch)
        records.set(`${record.collection}/${record.year}/${record.id}`, record.data);
    },
  };
  const result = await migrate({
    course: "programming-course-docs",
    source,
    target: resumeTarget,
    apply: true,
    writeSnapshot: async () => {},
  });
  assert.equal(result.target.missing, 5);
  assert.equal(result.target.verified, 405);
});

test("post-write source/target verification detects missing or changed writes", async () => {
  const target = makeTarget();
  const originalRead = target.readCourse;
  let reads = 0;
  target.readCourse = async () => {
    reads += 1;
    const records = await originalRead();
    if (reads > 1) records.delete("comments/2025/legacy-comment-1");
    return records;
  };
  await assert.rejects(
    migrate({
      course: "programming-course-docs",
      source: { readAll: async () => sourceRows },
      target,
      apply: true,
      writeSnapshot: async () => {},
    }),
    /Post-write record count/u,
  );
});
