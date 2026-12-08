import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
	test(`selected route notice fits at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 850 });
		const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
		await page.goto("/migrate/new");
		await hydrated;
		const notice = page.getByText("This route has not been verified end to end.");
		await expect(notice).toHaveCount(0);
		await page.getByText("GitHub", { exact: true }).click();
		const target = page.getByRole("button", { name: /GitHub Enterprise Cloud/ });
		await target.focus();
		await page.keyboard.press("Enter");
		await expect(notice).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await notice.scrollIntoViewIfNeeded();
		await page.screenshot({ path: testInfo.outputPath("route-notice.png") });
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		await page.getByRole("button", { name: "Batch", exact: true }).click();
		await expect(page.getByRole("button", { name: "Paste a list" })).toHaveAttribute("aria-pressed", "true");
		await page.getByRole("button", { name: "Choose from projects" }).click();
		await expect(page.getByRole("checkbox", { name: "Select all repositories in test-source-org" })).toBeDisabled();
		await expect(page.getByText("Not profiled yet. Profile it to choose its repositories.")).toBeVisible();
		await page.getByRole("button", { name: "Single repository" }).click();
		await page.getByLabel(/Repository name/).fill("api");
		await page.getByRole("button", { name: "Continue to source access" }).click();
		await page.getByRole("button", { name: "Continue to target" }).click();
		await expect(page.getByText("Destination credentials are missing on the server.")).toBeVisible();
		await page.getByRole("button", { name: "Continue to options" }).click();
		await expect(page.getByText("Configure destination credentials on the server.")).toBeVisible();
		await expect(page.locator('[data-migration-field="targetAuth"]')).toBeFocused();
	});
}


for (const width of [1280, 390]) {
	test(`batch project selection includes all 200 repositories at ${width}px`, async ({ page }, info) => {
		await page.setViewportSize({ width, height: 844 });
		const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
		await page.goto("/migrate/new");
		await hydrated;
		await page.getByText("Bitbucket Server", { exact: true }).click();
		await page.getByRole("button", { name: /GitHub Enterprise Cloud/ }).click();
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		await page.getByRole("button", { name: "Batch", exact: true }).click();
		await expect(page.getByRole("button", { name: "Choose from projects" })).toHaveAttribute("aria-pressed", "true");
		await page.getByRole("button", { name: "Continue to source access" }).click();
		await expect(page.getByText("Select at least one repository.")).toBeVisible();
		const search = page.getByRole("searchbox", { name: "Search projects" });
		await expect(search).toBeFocused();
		await search.fill("unknown");
		await expect(page.getByText("No matches.")).toBeVisible();
		await search.clear();

		await page.getByRole("button", { name: /^COMPONENTS/ }).press("Enter");
		const repoSearch = page.getByRole("searchbox", { name: "Search repositories" });
		await repoSearch.fill("service-");
		await expect(page.getByText("Showing 5 of 199 matching.")).toBeVisible();
		await page.getByRole("button", { name: "Select 199 matching" }).press("Space");
		await expect(page.getByRole("checkbox", { name: "Select all repositories in COMPONENTS" })).toBeChecked();
		await page.getByRole("button", { name: "Clear 199 matching" }).click();
		await expect(page.getByRole("checkbox", { name: "Select all repositories in COMPONENTS" })).not.toBeChecked();
		await page.getByRole("button", { name: "Select 199 matching" }).click();
		await page.getByRole("button", { name: /^PLATFORM/ }).click();
		await page.getByRole("checkbox", { name: /legacy-web-with-a-long/ }).press("Space");
		await expect(page.getByRole("checkbox", { name: "Select all repositories in PLATFORM" })).toBeChecked({ indeterminate: true });
		const selected = page.getByRole("complementary", { name: "Selected repositories" });
		await expect(selected.getByText("200 repositories")).toBeVisible();
		await expect(selected.getByText(/from 2 projects, ≥/)).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.screenshot({ path: info.outputPath("project-picker.png"), fullPage: true });

		await page.getByRole("button", { name: "Paste a list" }).click();
		const paste = page.getByRole("textbox", { name: /Repository list/ });
		await paste.fill("PLATFORM/payments-api");
		await expect(page.getByText("1 valid")).toBeVisible();
		await page.getByRole("button", { name: "Choose from projects" }).click();
		await page.getByRole("button", { name: "Continue to source access" }).click();
		await expect(page.getByText("Administrator-managed credentials")).toBeVisible();
		await page.getByRole("button", { name: "Back", exact: true }).click();
		await expect(selected.getByText("200 repositories")).toBeVisible();
		await page.getByRole("button", { name: "Paste a list" }).click();
		await expect(paste).toHaveValue("PLATFORM/payments-api");
	});
}
