import { expect, test } from "@playwright/test";
import { seedOperators } from "./fixtures/seed-operators";

for (const omit of [false,true]) test(`assigned operator confirms restart ${omit ? "without missing repositories" : "of the whole import"}`, async ({ browser }, info) => {
  const { suffix, password } = seedOperators("stopped-import");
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
    const action = card.getByRole("button", {name:omit ? /Restart without/ : "Restart import",exact:true});
    const dialog = page.getByRole("dialog");
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:900});
      await expect(action).toBeVisible();
      await expect(card.getByText("Missing from export", {exact:true})).toBeVisible();
      await expect(card.getByRole("button", {name:"Restart import",exact:true})).toBeVisible();
      await action.focus();
      await card.screenshot({path:info.outputPath(`restart-card-${width}.png`)});
      await action.press("Enter");
      await expect(dialog).toContainText(omit ? "1 repository exports again" : "the whole import (2 repositories)");
      await expect(dialog.getByRole("button", {name:"Restart import"})).toBeDisabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({path:info.outputPath(`restart-confirm-${width}.png`)});
      if (width === 1440) await page.keyboard.press("Escape");
    }
    await dialog.getByRole("textbox").fill("restart");
    await dialog.getByRole("button", {name:"Restart import"}).click();
    await expect(card).toContainText("Waiting");
    for (const tag of ["a","b"]) {
      const response = await context.request.get(`/api/migrate/${batchId}-${tag}`);
      expect((await response.json()).state).toBe(!omit || tag === "a" ? "queued" : "failed");
    }
  } finally { await context.close(); }
});
