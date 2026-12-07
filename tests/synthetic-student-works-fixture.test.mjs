import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSyntheticStudentWorks } from "../scripts/synthetic-student-works-fixture.mjs";

const createProjectFixture = async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "course-docs-synthetic-works-test-"));
  await mkdir(path.join(root, "public"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  return root;
};

test("synthetic student works writes the exact isolated roster and cleans only its own files", async (t) => {
  const projectRoot = await createProjectFixture(t);
  const fixture = await createSyntheticStudentWorks(projectRoot);
  const index = await readFile(fixture.paths.indexPath);

  assert.match(index.toString("utf8"), /Synthetic browser-test fixture only\./u);
  assert.deepEqual(await readdir(fixture.paths.worksRoot), ["2025"]);

  await fixture.cleanup();
  await assert.rejects(readFile(fixture.paths.indexPath), { code: "ENOENT" });
  assert.deepEqual(await readdir(path.join(projectRoot, "public")), []);
});

test("synthetic student works refuses an existing data tree and preserves it", async (t) => {
  const projectRoot = await createProjectFixture(t);
  const worksRoot = path.join(projectRoot, "public", "student-works");
  await mkdir(worksRoot);
  const marker = path.join(worksRoot, "keep.txt");
  await writeFile(marker, "pre-existing fixture data", { flag: "wx" });

  await assert.rejects(createSyntheticStudentWorks(projectRoot), /Refusing to replace existing/u);
  assert.equal(await readFile(marker, "utf8"), "pre-existing fixture data");
});

test("fixture cleanup preserves unexpected paths created during the browser run", async (t) => {
  const projectRoot = await createProjectFixture(t);
  const fixture = await createSyntheticStudentWorks(projectRoot);
  const unexpectedPath = path.join(fixture.paths.studentRoot, "unexpected.txt");
  await writeFile(unexpectedPath, "preserve this file", { flag: "wx" });

  await assert.rejects(fixture.cleanup(), /changed; leaving it in place/u);
  assert.equal(await readFile(unexpectedPath, "utf8"), "preserve this file");
});
