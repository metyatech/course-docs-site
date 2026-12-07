import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureRelativePath = path.join(
  "tests",
  "fixtures",
  "optional-goals",
  "public",
  "student-works",
  "2025",
  "student-fixture",
  "index.html",
);
const expectedIndexSha256 = "5a1517b61ef356a18defc351dd6635dd08c421cf668c0cd6e1560b7e788a9b85";

const getFixtureBytes = async () => {
  const bytes = await readFile(path.join(repositoryRoot, fixtureRelativePath));
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  if (actualHash !== expectedIndexSha256) {
    throw new Error("Synthetic student-work fixture bytes do not match the reviewed fixture.");
  }
  return bytes;
};

const samePath = (left, right) => {
  const normalize = (value) => path.resolve(value).replaceAll("/", "\\").toLowerCase();
  return normalize(left) === normalize(right);
};

const assertPhysicalPath = async (targetPath, kind) => {
  const absolutePath = path.resolve(targetPath);
  const parsed = path.parse(absolutePath);
  const segments = absolutePath.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let currentPath = parsed.root;

  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index]);
    const info = await lstat(currentPath);
    if (info.isSymbolicLink()) {
      throw new Error(
        `Synthetic fixture path contains a symbolic link: ${path.relative(repositoryRoot, currentPath)}`,
      );
    }
    const resolvedPath = await realpath(currentPath);
    if (!samePath(currentPath, resolvedPath)) {
      throw new Error(
        `Synthetic fixture path contains a reparse point: ${path.relative(repositoryRoot, currentPath)}`,
      );
    }
    if (index < segments.length - 1 && !info.isDirectory()) {
      throw new Error(
        `Synthetic fixture ancestor is not a directory: ${path.relative(repositoryRoot, currentPath)}`,
      );
    }
    if (index === segments.length - 1) {
      if (kind === "directory" && !info.isDirectory()) {
        throw new Error(
          `Synthetic fixture path is not a directory: ${path.relative(repositoryRoot, currentPath)}`,
        );
      }
      if (kind === "file" && !info.isFile()) {
        throw new Error(
          `Synthetic fixture path is not a regular file: ${path.relative(repositoryRoot, currentPath)}`,
        );
      }
    }
  }
  return lstat(absolutePath);
};

const getDirectoryIdentity = (info) => ({
  dev: info.dev,
  ino: info.ino,
  birthtimeMs: info.birthtimeMs,
});

const hasSameIdentity = (info, identity) =>
  info.dev === identity.dev &&
  info.ino === identity.ino &&
  info.birthtimeMs === identity.birthtimeMs;

const readEntries = async (directoryPath) => (await readdir(directoryPath)).sort();

const getPaths = (projectRoot) => {
  const publicRoot = path.resolve(projectRoot, "public");
  const worksRoot = path.join(publicRoot, "student-works");
  const yearRoot = path.join(worksRoot, "2025");
  const studentRoot = path.join(yearRoot, "student-fixture");
  return {
    publicRoot,
    worksRoot,
    yearRoot,
    studentRoot,
    indexPath: path.join(studentRoot, "index.html"),
  };
};

export const assertSyntheticStudentWorks = async (projectRoot = repositoryRoot) => {
  const fixtureBytes = await getFixtureBytes();
  const paths = getPaths(projectRoot);
  await assertPhysicalPath(paths.publicRoot, "directory");
  await assertPhysicalPath(paths.worksRoot, "directory");
  await assertPhysicalPath(paths.yearRoot, "directory");
  await assertPhysicalPath(paths.studentRoot, "directory");
  await assertPhysicalPath(paths.indexPath, "file");

  const [years, students, files, actualBytes] = await Promise.all([
    readEntries(paths.worksRoot),
    readEntries(paths.yearRoot),
    readEntries(paths.studentRoot),
    readFile(paths.indexPath),
  ]);
  if (
    years.length !== 1 ||
    years[0] !== "2025" ||
    students.length !== 1 ||
    students[0] !== "student-fixture" ||
    files.length !== 1 ||
    files[0] !== "index.html" ||
    !actualBytes.equals(fixtureBytes)
  ) {
    throw new Error(
      "Student works must contain only the exact synthetic fixture roster and bytes.",
    );
  }
  return paths;
};

export const createSyntheticStudentWorks = async (projectRoot = repositoryRoot) => {
  const fixtureBytes = await getFixtureBytes();
  const paths = getPaths(projectRoot);
  await assertPhysicalPath(paths.publicRoot, "directory");

  try {
    await lstat(paths.worksRoot);
    throw new Error("Refusing to replace existing public/student-works data.");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const createdDirectories = [];
  let createdFileIdentity;
  let fileWritten = false;
  let closed = false;

  const createDirectory = async (directoryPath) => {
    await mkdir(directoryPath);
    const info = await assertPhysicalPath(directoryPath, "directory");
    createdDirectories.push({ path: directoryPath, identity: getDirectoryIdentity(info) });
  };

  const cleanup = async () => {
    if (closed) return;
    closed = true;

    if (createdFileIdentity) {
      await assertPhysicalPath(paths.indexPath, "file");
      const [currentInfo, currentBytes, files] = await Promise.all([
        lstat(paths.indexPath),
        readFile(paths.indexPath),
        readEntries(paths.studentRoot),
      ]);
      if (
        !hasSameIdentity(currentInfo, createdFileIdentity) ||
        files.length !== 1 ||
        files[0] !== "index.html" ||
        !currentBytes.equals(fixtureBytes)
      ) {
        throw new Error("Synthetic student-work fixture changed; leaving it in place.");
      }
      await unlink(paths.indexPath);
    }

    for (const directory of createdDirectories.toReversed()) {
      await assertPhysicalPath(directory.path, "directory");
      const [currentInfo, entries] = await Promise.all([
        lstat(directory.path),
        readEntries(directory.path),
      ]);
      if (!hasSameIdentity(currentInfo, directory.identity) || entries.length !== 0) {
        throw new Error("Synthetic student-work directories changed; leaving them in place.");
      }
      await rmdir(directory.path);
    }
  };

  try {
    await createDirectory(paths.worksRoot);
    await createDirectory(paths.yearRoot);
    await createDirectory(paths.studentRoot);
    const file = await open(paths.indexPath, "wx");
    try {
      createdFileIdentity = getDirectoryIdentity(await file.stat());
      await file.writeFile(fixtureBytes);
      await file.sync();
      fileWritten = true;
    } finally {
      await file.close();
    }
    await assertSyntheticStudentWorks(projectRoot);
    return {
      paths,
      cleanup,
    };
  } catch (error) {
    if (!fileWritten && createdFileIdentity) {
      // Keep partial or externally changed files for inspection; only completed fixtures are cleaned.
      createdFileIdentity = undefined;
    }
    try {
      await cleanup();
    } catch {
      // Preserve the original setup error and leave any unexpected paths untouched.
    }
    throw error;
  }
};
