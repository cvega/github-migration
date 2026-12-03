import { expect, test } from "@playwright/test";

test("Every scope asks only for the selected edition's required field", async ({ page }, info) => {
  await page.route("**/api/rate-limits", route => route.fulfill({ json: {} }));
  const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
  await page.route("**/api/profile/queue?provider=*", route => route.fulfill({json: {pending: 2, failed: 1}}));
  await page.goto("/profile");
  await hydrated;
  await page.getByRole("button", {name: "New profile"}).click();
  const dialog = page.getByRole("dialog");
  for (const [edition, field, unit, one] of [
    ["GitHub.com", "Enterprise slug", "organization", "Organization"],
    ["GitLab.com", "Top-level group", "group", "Group path"],
    ["GitHub Enterprise Server", "", "organization", "Organization"],
    ["GitLab Self-Managed", "", "group", "Group path"],
    ["Bitbucket Data Center", "", "project", "Project key"],
    ["Bitbucket Cloud", "", "workspace", "Workspace slug"],
  ] as const) {
    await dialog.getByRole("radio", {name: new RegExp(edition)}).check();
    await dialog.getByRole("radio", {name: `Every ${unit}`}).check();
    if (field) {
      const input = dialog.getByLabel(field, {exact: true});
      await expect(input).toHaveAttribute("required", "");
      await expect(input).toHaveValue("");
      await input.fill("example");
    } else await expect(dialog.getByRole("textbox")).toHaveCount(0);
    await expect(dialog.getByText(/2 waiting · 1 failed to start/)).toBeVisible();
    if (edition === "GitHub Enterprise Server") {
      await expect(dialog.getByText(/Site administrators/)).toBeVisible();
      for (const width of [1280, 390]) {
        await page.setViewportSize({width, height: 900});
        await dialog.getByText("Source", {exact: true}).scrollIntoViewIfNeeded();
        const bounds = await dialog.getByRole("group", {name: "Source", exact: true}).boundingBox();
        expect(bounds && bounds.x + bounds.width).toBeLessThanOrEqual(width);
        await dialog.screenshot({path: info.outputPath(`every-${width}.png`)});
      }
    }
    await dialog.getByLabel(`One ${unit}`).press("Space");
    await expect(dialog.getByLabel(one, {exact: true})).toBeVisible();
  }
});
