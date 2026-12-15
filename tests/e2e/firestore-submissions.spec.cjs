const { expect, test } = require("@playwright/test");
const { suiteConfig } = require("./suite-config.cjs");

const mode = process.env.E2E_FIRESTORE_MODE;
const loopbackAppOrigin = new URL(process.env.E2E_BASE_URL).origin;
const emulatorOrigin = "http://127.0.0.1:8085";
const blockedOrigins = new Set();

test("home renders in the Firestore emulator browser run", async ({ page }) => {
  await preparePage(page);
  const response = await page.goto("/");
  expect(response?.ok()).toBeTruthy();
  await expect(page.locator("main").first()).toBeVisible();
});

test("docs intro renders in the Firestore emulator browser run", async ({ page }) => {
  await preparePage(page);
  const response = await page.goto(suiteConfig.docsIntroPath);
  expect(response?.ok()).toBeTruthy();
  await expect(page.locator("main").first()).toBeVisible();
});

const preparePage = async (page) => {
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (["about:", "blob:", "data:"].includes(requestUrl.protocol)) {
      await route.continue();
      return;
    }
    if (!/^https?:$/u.test(requestUrl.protocol)) {
      blockedOrigins.add(requestUrl.origin || requestUrl.protocol);
      await route.abort();
      return;
    }
    if (requestUrl.origin !== loopbackAppOrigin && requestUrl.origin !== emulatorOrigin) {
      blockedOrigins.add(requestUrl.origin);
      await route.abort();
      return;
    }
    await route.continue();
  });
  await page.addInitScript(() => {
    globalThis.__FIREBASE_DEFAULTS__ = {
      ...(globalThis.__FIREBASE_DEFAULTS__ ?? {}),
      emulatorHosts: {
        ...(globalThis.__FIREBASE_DEFAULTS__?.emulatorHosts ?? {}),
        firestore: "127.0.0.1:8085",
      },
    };
  });
};

const openSubmissions = async (
  page,
  readOnly,
  expectedIntro = "Synthetic introduction seeded in the Firestore emulator.",
) => {
  await preparePage(page);
  const configResponse = await page.request.get("/api/submissions/config/");
  expect(configResponse.status()).toBe(200);
  const config = await configResponse.json();
  expect(config).toMatchObject({
    backend: "firebase",
    courseId: "optional-goals",
    readOnly,
    firebase: {
      projectId: "demo-course-docs-rules",
      apiKey: "synthetic-browser-test-key",
      authDomain: "localhost",
      appId: "1:1234567890:web:synthetic",
    },
  });
  expect(Object.keys(config.firebase).sort()).toEqual([
    "apiKey",
    "appId",
    "authDomain",
    "projectId",
  ]);

  const response = await page.goto(suiteConfig.submissionsPath);
  expect(response?.status()).toBe(200);
  await expect(page.locator("main").first()).toBeVisible();
  const workCard = page.getByTestId("work-card-student-fixture");
  await expect(workCard).toBeVisible();
  await expect(workCard.getByTestId("work-intro-text")).toHaveText(expectedIntro);
  expect(blockedOrigins).toEqual(new Set());
  return workCard;
};

const verifyWritableMode = async ({ page }) => {
  const mutationPaths = [];
  page.on("request", (request) => {
    const requestUrl = new URL(request.url());
    if (request.method() !== "GET" && requestUrl.origin === loopbackAppOrigin) {
      mutationPaths.push(`${request.method()} ${requestUrl.pathname}`);
    }
  });

  const workCard = await openSubmissions(page, false);
  await expect(workCard.getByTestId("work-intro-open")).toBeEnabled();
  await workCard.getByTestId("work-intro-open").click();
  await workCard
    .getByTestId("work-intro-input")
    .fill("Synthetic introduction updated through Firebase API.");
  const introSaveResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/submissions/intros/" &&
      response.request().method() === "POST",
  );
  await workCard.getByTestId("work-intro-save").click();
  const introResponse = await introSaveResponse;
  const introRequestHeaders = await introResponse.request().allHeaders();
  expect(
    introResponse.status(),
    `Intro save returned ${introResponse.status()} for ${new URL(introResponse.url()).origin}; ` +
      `Origin=${introRequestHeaders.origin ?? "missing"}, ` +
      `Host=${introRequestHeaders.host ?? "missing"}, ` +
      `X-Forwarded-Host=${introRequestHeaders["x-forwarded-host"] ?? "missing"}, ` +
      `X-Forwarded-Proto=${introRequestHeaders["x-forwarded-proto"] ?? "missing"}, ` +
      `Sec-Fetch-Site=${introRequestHeaders["sec-fetch-site"] ?? "missing"}`,
  ).toBe(200);
  await expect(workCard.getByTestId("work-intro-text")).toHaveText(
    "Synthetic introduction updated through Firebase API.",
  );

  await workCard.getByTestId("comment-open").click();
  await expect(page.getByTestId("comment-panel")).toBeVisible();
  await expect(page.getByText("Synthetic comment seeded in the Firestore emulator.")).toBeVisible();
  await expect(page.getByTestId("comment-delete")).toHaveCount(0);
  await page.getByTestId("comment-name").fill("Browser tester");
  await page
    .getByTestId("comment-message")
    .fill("Synthetic browser comment created through the same-origin API.");
  await page.getByTestId("comment-submit").click();
  await expect(
    page.getByText("Synthetic browser comment created through the same-origin API."),
  ).toBeVisible();
  const normalizedMutationPaths = mutationPaths.map((path) => path.replace(/\/$/u, ""));
  expect(normalizedMutationPaths).toContain("POST /api/submissions/intros");
  expect(normalizedMutationPaths).toContain("POST /api/submissions/comments");
  expect(blockedOrigins).toEqual(new Set());
};

const verifyReadOnlyMode = async ({ page }) => {
  const workCard = await openSubmissions(
    page,
    true,
    "Synthetic introduction updated through Firebase API.",
  );
  await expect(page.getByTestId("read-only-notice")).toBeVisible();
  await expect(workCard.getByTestId("work-intro-open")).toBeDisabled();
  await workCard.getByTestId("comment-open").click();
  await expect(page.getByTestId("comment-panel")).toBeVisible();
  await expect(page.getByTestId("comment-message")).toBeDisabled();
  await expect(page.getByTestId("comment-submit")).toBeDisabled();

  const origin = loopbackAppOrigin;
  const introResponse = await page.request.post("/api/submissions/intros/", {
    headers: { origin, "content-type": "application/json" },
    data: { year: "2025", studentId: "student-fixture", intro: "must not be written" },
  });
  const commentResponse = await page.request.post("/api/submissions/comments/", {
    headers: { origin, "content-type": "application/json" },
    data: {
      year: "2025",
      studentId: "student-fixture",
      authorName: "Browser tester",
      message: "must not be written",
    },
  });
  expect(introResponse.status()).toBe(503);
  expect(commentResponse.status()).toBe(503);
  expect(blockedOrigins).toEqual(new Set());
};

if (mode === "writable") {
  test(
    "Firebase browser reads and same-origin API writes update the live roster",
    verifyWritableMode,
  );
} else if (mode === "read-only") {
  test(
    "Firebase read-only mode disables UI writes and rejects direct same-origin API mutations",
    verifyReadOnlyMode,
  );
} else {
  throw new Error("Set E2E_FIRESTORE_MODE to writable or read-only.");
}
