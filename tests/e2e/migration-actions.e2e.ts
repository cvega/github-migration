import { expect, type Page, test } from "@playwright/test";

// These routed responses pin the failure text each migration-detail dialog shows,
// without changing the seeded migrations other tests read.

async function openDetail(page: Page, id: string) {
	const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
	await page.goto(`/migrate/${id}`);
	await hydrated;
}

test("keeps the cancel dialog open with the reason a cancellation failed", async ({ page }, info) => {
	const id = "seed-e2e-ghe-active";
	let refreshFails = false;
	await page.route(`**/api/migrate/${id}`, async (route) => {
		const method = route.request().method();
		if (method === "DELETE") {
			await route.fulfill(
				refreshFails ? { status: 202, json: { ok: true } } : { status: 500, body: "" },
			);
			return;
		}
		if (refreshFails) {
			await route.fulfill({ status: 503, body: "" });
			return;
		}
		await route.fallback();
	});
	await openDetail(page, id);

	await page.getByRole("button", { name: "Cancel migration" }).click();
	const dialog = page.getByRole("dialog", { name: "Cancel this migration?" });
	await dialog.getByLabel(/Type tenant\/live-repo to confirm/).fill("tenant/live-repo");
	const submit = dialog.getByRole("button", { name: "Cancel Migration" });
	await submit.click();
	await expect(dialog.getByRole("alert")).toHaveText("Failed to cancel migration: HTTP 500");
	await expect(submit).toBeEnabled();

	refreshFails = true;
	await submit.click();
	await expect(dialog.getByRole("alert")).toHaveText(
		"Cancellation was accepted, but migration state could not be refreshed",
	);
	for (const width of [390, 1280]) {
		await page.setViewportSize({ width, height: 844 });
		expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
		await page.screenshot({ path: info.outputPath(`cancel-error-${width}.png`) });
	}
	await dialog.getByRole("button", { name: "Keep running" }).click();
	await expect(dialog).toHaveCount(0);
});

test("keeps the restart form open with the reason a restart failed", async ({ page }, info) => {
	const id = "seed-e2e-gitlab-failed";
	let rejection: { status: number; json?: unknown; body?: string } = {
		status: 422,
		json: { error: "Restart refused for this fixture" },
	};
	await page.route(`**/api/migrate/${id}/restart`, (route) => route.fulfill(rejection));
	await openDetail(page, id);

	await page.getByRole("button", { name: "Restart", exact: true }).click();
	const restart = page.getByRole("dialog", { name: "Restart Migration" });
	const submit = restart.getByRole("button", { name: "Restart Migration", exact: true });
	await submit.click();
	await expect(restart.getByRole("alert")).toHaveText("Restart refused for this fixture");

	rejection = { status: 500, body: "<html>bad gateway</html>" };
	await submit.click();
	await expect(restart.getByRole("alert")).toHaveText("HTTP 500");
	for (const width of [390, 1280]) {
		await page.setViewportSize({ width, height: 844 });
		expect(await restart.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
		await page.screenshot({ path: info.outputPath(`restart-error-${width}.png`) });
	}
	await restart.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(restart).toHaveCount(0);
	await page.getByRole("button", { name: "Restart", exact: true }).click();
	await expect(restart.getByRole("alert")).toHaveCount(0);
});
