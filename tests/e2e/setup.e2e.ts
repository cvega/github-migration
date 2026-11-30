import { expect, test } from "@playwright/test";

test("reports server configuration readiness and opens profile", async ({ page }) => {
	const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
	await page.goto("/setup");
	await hydrated;

	await expect(page.getByRole("heading", { name: "Setup", exact: true })).toBeVisible();
	await expect(page.getByText("Sources ready", { exact: true })).toBeVisible();
	await expect(page.getByText("Targets ready", { exact: true })).toBeVisible();

	await expect(page.getByRole("heading", { name: "GitHub", exact: true })).toBeVisible();
	await expect(page.getByRole("heading", { name: "GitLab", exact: true })).toBeVisible();
	await expect(page.getByRole("heading", { name: "Bitbucket Server", exact: true })).toBeVisible();
	await expect(page.getByText("Missing credentials", { exact: true })).toHaveCount(2);
	await expect(page.getByText("Profile ready", { exact: true })).toBeVisible();

	// The e2e server also configures a GHES target from inert placeholders, ready for Bitbucket only.
	const cloud = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "GitHub Enterprise Cloud" }) });
	await expect(cloud).toHaveCount(1);
	await expect(cloud.getByText("Execution setup incomplete", { exact: true })).toBeVisible();
	await expect(cloud.getByText("test-target-org, alternate-org, archive-org", { exact: true })).toBeVisible();
	await expect(cloud.getByText("Blocked", { exact: true })).toHaveCount(3);
	const server = page.getByRole("article").filter({ hasText: "bitbucket-migration-test" });
	await expect(server).toHaveCount(1);
	await expect(server.getByText("Migration ready", { exact: true })).toBeVisible();
	await expect(server.getByText("Ready", { exact: true })).toHaveCount(1);

	await page.getByRole("link", { name: "Start profile" }).click();
	await expect(page).toHaveURL(/\/profile$/);
	await expect(page.getByRole("heading", { name: "Source profiles", exact: true })).toBeVisible();
});