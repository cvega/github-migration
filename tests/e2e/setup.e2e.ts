import { expect, test } from "@playwright/test";

test("reports server configuration readiness and opens profile", async ({ page }, info) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
	await page.goto("/profile");
	await hydrated;
	await page.getByRole("link", { name: "Setup", exact: true }).first().click();

	await expect(page.getByRole("heading", { name: "Setup", exact: true })).toBeVisible();
	await expect(page.getByText("Sources ready", { exact: true })).toBeVisible();
	await expect(page.getByText("Migration setup incomplete", { exact: true })).toBeVisible();

	await expect(page.getByRole("heading", { name: "GitHub", exact: true })).toBeVisible();
	await expect(page.getByRole("heading", { name: "GitLab", exact: true })).toBeVisible();
	await expect(page.getByRole("heading", { name: "Bitbucket Server", exact: true })).toBeVisible();
	await expect(page.getByText("Missing credentials", { exact: true })).toHaveCount(1);
	await expect(page.getByText("Profile ready", { exact: true })).toBeVisible();

	// The e2e server also configures a credential-less GHES target, which has its own card.
	const cloud = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "GitHub Enterprise Cloud" }) });
	await expect(cloud).toHaveCount(1);
	await expect(cloud.getByText("Execution setup incomplete", { exact: true })).toBeVisible();
	await expect(cloud.getByText("test-target-org, alternate-org, archive-org", { exact: true })).toBeVisible();
	await expect(cloud.getByText("Blocked", { exact: true })).toHaveCount(4);
	for (const label of ["GitHub Enterprise Server", "GitLab Self-Managed", "Bitbucket Cloud", "Bitbucket Data Center"]) {
		await expect(cloud.getByText(label, { exact: true })).toHaveCount(1);
	}
	await expect(cloud.getByText("Bitbucket Cloud isn't configured. Set BITBUCKET_CLOUD_SOURCE_TOKEN, BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT.", { exact: true })).toBeVisible();
	await expect(cloud.getByText(/Missing GitHub target authentication/)).toHaveCount(1);
	const enterprise = page.getByRole("article").filter({ hasText: "bitbucket-migration-test" });
	await expect(enterprise.getByText("GHES_TARGET_TOKEN is required", { exact: true })).toHaveCount(1);
	for (const target of [cloud, enterprise]) {
		await expect(target.getByText("ARCHIVE_DIR is required", { exact: true })).toHaveCount(1);
	}
	await expect(enterprise.getByText("EXPORTER_ARCHIVE_VOLUME is required", { exact: true })).toHaveCount(1);
	expect(errors).toEqual([]);
	for (const width of [1280, 390]) {
		await page.setViewportSize({ width, height: 844 });
		await page.getByRole("link", { name: "Manage target organizations" }).focus();
		await expect(page.getByRole("link", { name: "Manage target organizations" })).toBeFocused();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await cloud.scrollIntoViewIfNeeded();
		await page.locator("#targets").screenshot({ path: info.outputPath(`setup-connections-${width}.png`) });
	}
	await expect(page.getByRole("article").filter({ hasText: "bitbucket-migration-test" })).toHaveCount(1);

	await page.getByRole("link", { name: "Start profile" }).click();
	await expect(page).toHaveURL(/\/profile$/);
	await expect(page.getByRole("heading", { name: "Source profiles", exact: true })).toBeVisible();
});