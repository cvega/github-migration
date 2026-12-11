import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
	test(`Path shows the missing GHEC target authentication at ${width}px`, async ({ page }, info) => {
		await page.setViewportSize({ width, height: 850 });
		await page.route("**/api/rate-limits", route => route.fulfill({ json: {} }));
		const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
		await page.goto("/migrate/new");
		await hydrated;
		await page.getByText("Bitbucket Server", { exact: true }).click();
		await expect(page.getByRole("button", { name: /GitHub Enterprise Server/ })).toBeVisible();
		const target = page.getByRole("button", { name: /GitHub Enterprise Cloud/ });
		await expect(target).toBeDisabled();
		await expect(target).toContainText("Missing GitHub target authentication");
		await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.screenshot({ path: info.outputPath("path-target-auth.png"), fullPage: true });
	});
}
