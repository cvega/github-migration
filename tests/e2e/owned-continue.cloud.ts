import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { seedOperators } from "./fixtures/seed-operators";

function checkpoint(suffix: string) {
  const db = new Database(".e2e-data/gh-migrate.db", { readonly: true });
  try {
    return db.query(`SELECT id, phase, archive_path, archive_sha256, archive_evidence, ghes_import_id
      FROM ghes_import_jobs WHERE id=?`).get(`review-${suffix}`);
  } finally { db.close(); }
}

for (const [mode, title] of [
  ["archive-import", "operator approves the retained archive before explicitly continuing"],
  ["archive-team", "archive with teams requires administrator approval"],
  ["unmapped-import", "operator sees why Continue is disabled"],
  ["review-import", "assigned operator continues the reviewed import"],
] as const) test(title, async ({ browser }, info) => {
  const { suffix, password } = seedOperators(mode);
  const unmapped = mode !== "review-import";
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
        await expect(card).toContainText(mode === "archive-import" ? "Nothing has been uploaded." : "Available once everyone in this import is mapped.");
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
    const review = card.getByRole("button", {name:"Review mappings"});
    const original = checkpoint(suffix);
    if (mode === "archive-import") {
      const path = `.e2e-data/export-${suffix}`;
      expect(original).toMatchObject({ phase:"archive_review", archive_path:path, ghes_import_id:null });
      const bytes = readFileSync(path);
      writeFileSync(path, "changed");
      await review.press("Enter");
      await expect(card.getByRole("alert")).toContainText("Could not verify");
      await expect(review).toBeFocused();
      await expect(action).toBeDisabled();
      writeFileSync(path, bytes);
      await review.press("Enter");
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText(`private-review-user-${suffix}`);
      await expect(dialog).toContainText("ghes.example");
      await expect(dialog).toContainText("bitbucket-migration-test");
      await page.keyboard.press("Escape");
      await expect(review).toBeFocused();
      await expect(action).toBeDisabled();
      await review.press("Enter");
      await dialog.getByRole("button",{name:/Change/}).press("Enter");
      const field = dialog.getByLabel("Existing GHES login");
      await expect(field).toBeFocused();
      await field.fill("archive-absent");
      await field.press("Enter");
      await expect(dialog.getByRole("alert")).toContainText("Could not verify this account");
      await expect(field).toBeFocused();
      await field.fill("archive-existing");
      await field.press("Enter");
      const approve = dialog.getByRole("button",{name:/Approve for this migration/});
      await expect(approve).toBeFocused();
      await expect(dialog).toContainText("@Archive-Existing");
      await dialog.locator("summary").click();
      for (const width of [1440,390]) {
        await page.setViewportSize({width,height:900});
        await expect(dialog).toContainText("private-b-billing");
        expect(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
        await dialog.screenshot({path:info.outputPath(`archive-review-${width}.png`)});
      }
      await approve.press("Enter");
      await expect(action).toBeFocused();
      await expect(card).not.toContainText("private-review-user");
      for (const tag of ["a","b"]) {
        const response = await context.request.get(`/api/migrate/${batchId}-${tag}`);
        expect((await response.json()).state).toBe("reconciliation_required");
      }
      expect(checkpoint(suffix)).toEqual(original);
      for (const width of [1440,390]) {
        await page.setViewportSize({width,height:900});
        await card.screenshot({path:info.outputPath(`approved-${width}.png`)});
      }
    }
    await expect(review).toHaveCount(0);
    if (mode === "archive-team" || mode === "unmapped-import") {
      await expect(card).toContainText("An administrator");
      return;
    }
    await action.press("Enter");
    await expect(card).toContainText("Waiting");
    expect(checkpoint(suffix)).toEqual(original);
    for (const tag of ["a","b"]) {
      const response = await context.request.get(`/api/migrate/${batchId}-${tag}`);
      expect((await response.json()).state).toBe("queued");
    }
  } finally { await context.close(); }
});
