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
		await page.getByLabel(/Repository name/).fill("api");
		await page.getByRole("button", { name: "Continue to source access" }).click();
		await page.getByRole("button", { name: "Continue to target" }).click();
		await expect(page.getByText("Destination credentials are missing on the server.")).toBeVisible();
		await page.getByRole("button", { name: "Continue to options" }).click();
		await expect(page.getByText("Configure destination credentials on the server.")).toBeVisible();
		await expect(page.locator('[data-migration-field="targetAuth"]')).toBeFocused();
	});
}
