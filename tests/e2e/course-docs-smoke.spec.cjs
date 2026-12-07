const { expect, test } = require("@playwright/test");
const { suiteConfig } = require("./suite-config.cjs");

const submissionsFixtureEnabled = process.env.E2E_SUBMISSIONS_READ_ONLY_FIXTURE === "true";
const fixtureStudentId = "student-fixture";

test.beforeAll(async () => {
  if (!submissionsFixtureEnabled) return;
  const { assertSyntheticStudentWorks } =
    await import("../../scripts/synthetic-student-works-fixture.mjs");
  await assertSyntheticStudentWorks(process.cwd());
});

test("home renders (redirect ok)", async ({ page }) => {
  const response = await page.goto("/");
  if (!response) throw new Error("Response is null");
  expect(response.ok()).toBeTruthy();
  await expect(page.locator("main").first()).toBeVisible();
});

test("docs intro renders", async ({ page }) => {
  const response = await page.goto(suiteConfig.docsIntroPath);
  if (!response) throw new Error("Response is null");
  expect(response.ok()).toBeTruthy();
  await expect(page.locator("main").first()).toBeVisible();
});

test("submissions renders", async ({ page }) => {
  if (!suiteConfig.enableSubmissions) {
    test.skip(true, "submissions page is disabled for this course");
  }

  const mutationRequests = [];
  if (submissionsFixtureEnabled) {
    await page.route("**/rest/v1/**", async (route) => {
      const request = route.request();
      const requestUrl = new URL(request.url());
      if (request.method() === "OPTIONS") {
        await route.fulfill({
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, OPTIONS",
            "access-control-allow-headers": "*",
          },
        });
        return;
      }
      if (request.method() !== "GET") {
        mutationRequests.push(`${request.method()} ${requestUrl.pathname}`);
        await route.fulfill({ status: 405, body: "Read-only fixture" });
        return;
      }

      const records = requestUrl.pathname.endsWith("/work_intros")
        ? [
            {
              student_id: fixtureStudentId,
              intro: "Synthetic introduction for browser verification.",
              updated_at: "2026-01-01T00:00:00.000Z",
            },
          ]
        : requestUrl.pathname.endsWith("/work_comments")
          ? [
              {
                id: "comment-fixture",
                student_id: fixtureStudentId,
                author_name: "Fixture author",
                message: "Synthetic comment for browser verification.",
                created_at: "2026-01-02T00:00:00.000Z",
              },
            ]
          : [];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify(records),
      });
    });
  }

  const response = await page.goto(suiteConfig.submissionsPath);
  if (!response) throw new Error("Response is null");
  expect(response.ok()).toBeTruthy();
  await expect(page.locator("main").first()).toBeVisible();
  await expect(page.locator("header").first()).toBeVisible();
  await expect(page.locator("footer").first()).toBeVisible();
  if (submissionsFixtureEnabled) {
    await expect(page.getByTestId("read-only-notice")).toBeVisible();
    const workCard = page.getByTestId(`work-card-${fixtureStudentId}`);
    await expect(workCard).toBeVisible();
    await expect(workCard.getByTestId("work-intro-text")).toHaveText(
      "Synthetic introduction for browser verification.",
    );

    const introEditor = workCard.getByTestId("work-intro-open");
    await expect(introEditor).toBeDisabled();

    const commentOpen = workCard.getByTestId("comment-open");
    await expect(commentOpen).toBeEnabled();
    await commentOpen.click();

    await expect(page.getByTestId("comment-panel")).toBeVisible();
    await expect(page.getByText("Synthetic comment for browser verification.")).toBeVisible();
    await expect(page.getByTestId("comment-message")).toBeDisabled();
    await expect(page.getByTestId("comment-submit")).toBeDisabled();
    await expect(page.getByTestId("comment-delete")).toHaveCount(0);
    expect(mutationRequests).toEqual([]);
  }
});
