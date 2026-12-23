import { expect, test } from "@playwright/test";

test("searches projects and opens one scoped suggestion review", async ({ page }, info) => {
  await page.goto("/mannequins?target=enterprise&org=bitbucket-migration-test");
  const search = page.getByRole("searchbox", { name: "Find a project or source" });
  const entry = page.getByText("Review suggestions", { exact: true });
  const review = page.getByRole("link", { name: "Review project suggestions" });
  await expect(search).toBeHidden();
  await expect(page.getByRole("button", { name: /^Users/ })).toBeVisible();
  await entry.focus();
  await page.keyboard.press("Enter");
  await expect(search).toBeVisible();
  await expect(page.getByRole("button", { name: "Review project suggestions" })).toBeDisabled();
  await search.fill("does not exist");
  await expect(page.getByRole("status")).toHaveText("No projects match your search");
  await search.fill("BITBUCKET.INVALID");
  await expect(page.getByRole("radio", { name: "PLATFORM bitbucket.invalid" })).toBeVisible();
  await expect(page.getByRole("radio", { name: /gitlab.example.com/ })).toHaveCount(0);
  await search.fill("platform");
  const project = page.getByRole("radio", { name: "PLATFORM bitbucket.invalid" });
  await project.focus();
  await page.keyboard.press("Space");
  await expect(project).toBeChecked();
  await expect(review).toHaveAttribute("href", /target=enterprise&org=bitbucket-migration-test&provider=bitbucket-server&sourceOrigin=https%3A%2F%2Fbitbucket.invalid&run=seed-e2e-bitbucket-profile$/);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`suggestion-picker-${width}.png`) });
  }
  await review.click();
  await expect(page).toHaveURL(/run=seed-e2e-bitbucket-profile$/);
});
