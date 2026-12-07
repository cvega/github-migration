import { expect, test } from "@playwright/test";
import { CONFIG_CATALOG } from "../../src/lib/server/core/config/catalog";

test("groups editions and lists only connected, supported migration routes", async ({ page }, info) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
	await page.goto("/profile");
	await hydrated;
	await page.getByRole("link", { name: "Setup", exact: true }).first().click();

	await expect(page.getByRole("heading", { name: "Setup", exact: true })).toBeVisible();
	await expect(page.getByText("2 sources connected", { exact: true })).toBeVisible();
	await expect(page.getByText("0 targets ready", { exact: true })).toBeVisible();

	const sources = page.getByRole("region", { name: "Sources", exact: true });
	for (const name of ["GitHub", "Bitbucket"]) {
		await expect(sources.getByRole("heading", { name, exact: true })).toBeVisible();
	}
	await expect(sources.getByRole("heading", { name: "GitLab", exact: true })).toHaveCount(0);
	for (const name of [/^GitHub\.com\b/, /^GitLab\.com\b/, /^GitLab Self-Managed\b/, /^Bitbucket Cloud\b/]) {
		await expect(sources.getByRole("heading", { name, exact: true })).toHaveCount(0);
	}
	await expect(sources.getByRole("heading", { name: /^GitHub Enterprise Server\b/ })).toBeVisible();
	await expect(sources.getByRole("heading", { name: /^Bitbucket Data Center\b/ })).toBeVisible();
	await expect(sources.getByText("Not connected", { exact: false })).toHaveCount(0);
	await expect(sources.getByText("How to connect a source", { exact: true })).toHaveCount(0);
	await expect(sources.getByText("Profile ready", { exact: true })).toBeVisible();
	await expect(sources.getByText("test-source-org", { exact: true })).toBeVisible();
	await expect(sources.getByText("All projects this account can reach", { exact: true })).toBeVisible();
	await expect(sources.getByText("Same appliance as your GitHub Enterprise Server target.")).toBeVisible();
	await expect(sources.locator("dd").filter({ hasText: /^ghes\.example$/ })).toBeVisible();

	const cloud = page.getByRole("article", { name: "GitHub Enterprise Cloud" });
	await expect(cloud.getByText("Execution setup incomplete", { exact: true })).toBeVisible();
	await expect(cloud.getByRole("region",{name:"GitHub Enterprise Cloud organizations"}).getByRole("listitem")).toHaveCount(3);
	await expect(cloud.getByText("Limited by configuration", { exact: true })).toBeVisible();
	await expect(cloud.getByText(/Clear the configured list to manage organizations here/)).toBeVisible();
	await expect(cloud.getByRole("button",{name:"Add"})).toHaveCount(0);
	const cloudRoutes = cloud.getByRole("table", { name: "From each connected source" });
	await expect(cloudRoutes.getByRole("rowheader")).toHaveText(["GitHub Enterprise Server", "Bitbucket Data Center"]);
	await expect(cloudRoutes.getByText("Blocked", { exact: true })).toHaveCount(2);
	await expect(cloudRoutes.getByText("GitHub Enterprise Importer", { exact: true })).toBeVisible();
	await expect(cloudRoutes.getByText("Archive over SFTP, then import", { exact: true })).toBeVisible();
	await expect(cloud.getByText(/Missing GitHub target authentication/)).toHaveCount(1);
	const enterprise = page.getByRole("article", { name: "GitHub Enterprise Server" });
	await expect(enterprise.getByText("bitbucket-migration-test", { exact: true })).toBeVisible();
	await expect(enterprise.getByText("GHES target token is required", { exact: true })).toHaveCount(1);
	await expect(enterprise.getByText("GitHub sources migrate to GitHub Enterprise Cloud only, so they aren't listed here.")).toBeVisible();
	await expect(enterprise.getByText("Migration requests must use an allowed visibility. The GHES importer does not set repository visibility.")).toBeVisible();
	const enterpriseRoutes = enterprise.getByRole("table", { name: "From each connected source" });
	await expect(enterpriseRoutes.getByRole("rowheader")).toHaveText(["Bitbucket Data Center"]);
	await expect(enterpriseRoutes.getByText("ghe-migrator", { exact: true })).toBeVisible();
	await expect(enterprise.getByText("Exporter archive volume is required", { exact: true })).toHaveCount(1);

	const select = cloud.getByLabel("Preselected for users");
	await select.selectOption("internal");
	await expect(cloud.getByText("Visibility saved.")).toBeVisible();
	const rehydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
	await page.reload();
	await rehydrated;
	await expect(select).toHaveValue("internal");
	for (const option of ["Public", "Private"]) {
		await cloud.getByRole("checkbox", {name: option}).uncheck();
		await expect(select.locator("option", { hasText: option })).toHaveCount(0);
	}
	await expect(select).toHaveCount(0);
	const only = cloud.getByRole("checkbox", {name:"Internal"});
	await only.focus();
	await only.press("Space");
	await expect(only).toBeChecked();
	await expect(cloud.getByText("Every repository is created as Internal. Users don't see a choice.")).toBeVisible();
	for (const width of [1280, 390]) {
		await page.setViewportSize({width, height:844});
		await cloud.screenshot({path:info.outputPath(`setup-visibility-single-${width}.png`)});
	}
	await cloud.getByRole("checkbox", {name:"Private"}).check();
	await expect(select).toBeVisible();
	const content = await page.locator("main").textContent();
	for (const setting of Object.keys(CONFIG_CATALOG)) expect(content).not.toContain(setting);

	for (const width of [1280, 390]) {
		await page.setViewportSize({ width, height: 844 });
		const manage = enterprise.getByLabel("Add an organization");
		await cloud.screenshot({ path: info.outputPath(`setup-visibility-multiple-${width}.png`) });
		await enterprise.screenshot({ path: info.outputPath(`setup-visibility-ghes-${width}.png`) });
		await manage.focus();
		await expect(manage).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(enterprise.getByRole("button", { name: "Add", exact: true })).toBeFocused();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.evaluate(() => window.scrollTo(0, 0));
		await page.screenshot({ path: info.outputPath(`setup-editions-${width}.png`), fullPage: true });
	}

	const manage = enterprise.getByLabel("Add an organization");
	await manage.fill("a-very-long-organization-name-that-exceeds-the-github-login-limit");
	await manage.press("Enter");
	await expect(enterprise.getByRole("alert")).toHaveText("Enter a GitHub organization login, not a URL or repository name.");
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await page.screenshot({ path: info.outputPath("setup-editions-390-error.png"), fullPage: true });

	await cloud.getByRole("checkbox", { name: "Public" }).check();
	await expect(select.locator("option")).toHaveCount(3);
	await select.selectOption("private");
	await expect(cloud.locator("fieldset")).toBeEnabled();
	await page.getByRole("link", { name: "Start profile" }).click();
	await expect(page).toHaveURL(/\/profile$/);
	await expect(page.getByRole("heading", { name: "Source profiles", exact: true })).toBeVisible();
	expect(errors).toEqual([]);
});
