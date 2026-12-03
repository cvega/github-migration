import { expect, test } from "@playwright/test";

test("groups editions and lists only connected, supported migration routes", async ({ page }, info) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
	await page.goto("/profile");
	await hydrated;
	await page.getByRole("link", { name: "Setup", exact: true }).first().click();

	await expect(page.getByRole("heading", { name: "Setup", exact: true })).toBeVisible();
	await expect(page.getByText("2 of 6 sources connected", { exact: true })).toBeVisible();
	await expect(page.getByText("0 targets ready", { exact: true })).toBeVisible();

	const sources = page.getByRole("region", { name: "Sources", exact: true });
	for (const name of ["GitHub", "GitLab", "Bitbucket"]) {
		await expect(sources.getByRole("heading", { name, exact: true })).toBeVisible();
	}
	await expect(sources.getByText("Not connected ·")).toHaveCount(4);
	await expect(sources.getByText("Profile ready", { exact: true })).toBeVisible();
	await expect(sources.getByText("test-source-org", { exact: true })).toBeVisible();
	await expect(sources.getByText("All projects this account can reach", { exact: true })).toBeVisible();
	await expect(sources.getByText("Same appliance as your GitHub Enterprise Server target.")).toBeVisible();
	await expect(sources.locator("dd").filter({ hasText: /^ghes\.example$/ })).toBeVisible();

	const help = sources.getByText("How to connect a source", { exact: true });
	const githubSettings = sources.getByText("GITHUB_SOURCE_URL", { exact: true }).first();
	await expect(githubSettings).toBeHidden();
	await sources.getByRole("link", { name: "How to connect", exact: true }).first().focus();
	await page.keyboard.press("Enter");
	await expect(githubSettings).toBeVisible();
	await help.focus();
	await page.keyboard.press("Enter");
	await expect(githubSettings).toBeHidden();

	const cloud = page.getByRole("article", { name: "GitHub Enterprise Cloud" });
	await expect(cloud.getByText("Execution setup incomplete", { exact: true })).toBeVisible();
	await expect(cloud.getByRole("region",{name:"GitHub Enterprise Cloud organizations"}).getByRole("listitem")).toHaveCount(3);
	await expect(cloud.getByText(/Clear it to manage this list here/)).toBeVisible();
	await expect(cloud.getByRole("button",{name:"Add"})).toHaveCount(0);
	const cloudRoutes = cloud.getByRole("table", { name: "From each connected source" });
	await expect(cloudRoutes.getByRole("rowheader")).toHaveText(["GitHub Enterprise Server", "Bitbucket Data Center"]);
	await expect(cloudRoutes.getByText("Blocked", { exact: true })).toHaveCount(2);
	await expect(cloudRoutes.getByText("GitHub Enterprise Importer", { exact: true })).toBeVisible();
	await expect(cloudRoutes.getByText("Archive over SFTP, then import", { exact: true })).toBeVisible();
	await expect(cloud.getByText(/Missing GitHub target authentication/)).toHaveCount(1);
	const enterprise = page.getByRole("article", { name: "GitHub Enterprise Server" });
	await expect(enterprise.getByText("bitbucket-migration-test", { exact: true })).toBeVisible();
	await expect(enterprise.getByText("GHES_TARGET_TOKEN is required", { exact: true })).toHaveCount(1);
	await expect(enterprise.getByText("GitHub sources migrate to GitHub Enterprise Cloud only, so they aren't listed here.")).toBeVisible();
	const enterpriseRoutes = enterprise.getByRole("table", { name: "From each connected source" });
	await expect(enterpriseRoutes.getByRole("rowheader")).toHaveText(["Bitbucket Data Center"]);
	await expect(enterpriseRoutes.getByText("ghe-migrator", { exact: true })).toBeVisible();
	await expect(enterprise.getByText("EXPORTER_ARCHIVE_VOLUME is required", { exact: true })).toHaveCount(1);

	for (const width of [1280, 390]) {
		await page.setViewportSize({ width, height: 844 });
		const manage = enterprise.getByLabel("Add an organization");
		await manage.focus();
		await expect(manage).toBeFocused();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await manage.blur();
		await page.evaluate(() => window.scrollTo(0, 0));
		await page.screenshot({ path: info.outputPath(`setup-editions-${width}.png`), fullPage: true });
	}

	await page.getByRole("link", { name: "Start profile" }).click();
	await expect(page).toHaveURL(/\/profile$/);
	await expect(page.getByRole("heading", { name: "Source profiles", exact: true })).toBeVisible();
	expect(errors).toEqual([]);
});
