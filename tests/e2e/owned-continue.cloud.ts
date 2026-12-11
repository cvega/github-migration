import { expect, test } from "@playwright/test";
import { seedOperators } from "./fixtures/seed-operators";

for (const unmapped of [true,false]) test(unmapped ? "operator sees why Continue is disabled" : "assigned operator continues the reviewed import", async ({ browser }, info) => {
  const { suffix, password } = seedOperators(unmapped ? "unmapped-import" : "review-import");
  const context = await browser.newContext({ storageState: undefined });
  try {
    const page = await context.newPage();
    await page.goto("/login", { waitUntil: "networkidle" });
    await page.getByLabel("Username").fill(`portal-a-${suffix}`);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", {name:"Sign in"}).click();
    await expect(page.getByRole("heading", { name: "Profile, map, and migrate" })).toBeVisible();
    const batchId = `owned-import-${suffix}`;
    await Promise.all([
      page.waitForResponse(response => response.url().includes(`/batches/${batchId}/__data.json`)),
      page.goto(`/migrate/batches/${batchId}`),
    ]);
    const card = page.getByRole("article", {name:"Import 1",exact:true});
    const action = card.getByRole("button", {name:"Continue import"});
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:900});
      if (unmapped) {
        await expect(action).toBeDisabled();
        await expect(card).toContainText("Available once everyone in this import is mapped.");
      } else {
        await expect(action).toBeEnabled();
        await expect(card).toContainText("Every person and team has a saved mapping decision");
        await action.focus();
      }
      await expect(card).not.toContainText("private-review-user");
      await expect(card.getByText("Open Mappings")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await card.screenshot({path:info.outputPath(`continue-card-${width}.png`)});
    }
    if (unmapped) return;
    await action.press("Enter");
    await expect(card).toContainText("Waiting");
    for (const tag of ["a","b"]) {
      const response = await context.request.get(`/api/migrate/${batchId}-${tag}`);
      expect((await response.json()).state).toBe("queued");
    }
  } finally { await context.close(); }
});
