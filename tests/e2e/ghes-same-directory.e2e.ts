import { expect, test } from "@playwright/test";

// Same directory is one statement per GHES instance, made on Mappings. It only
// lets review propose a map for that group, and records who turned it on.
test("turns same directory on and off for the GHES instance", async ({ page }, info) => {
	for (const [width, height] of [
		[1280, 800],
		[1024, 768],
		[390, 844],
	] as const) {
		await page.setViewportSize({ width, height });
		await page.goto("/mannequins?target=enterprise&org=bitbucket-migration-test");
		const turnOn = page.getByRole("button", { name: "Turn on" });
		await expect(turnOn).toBeEnabled();
		await expect(page.getByText("Same directory on ghes.example: Off", { exact: true })).toBeVisible();
		await expect(
			page.getByText(
				"Turn this on only when source accounts and ghes.example accounts come from one directory, so the same login is the same person. Review then proposes a map for people whose emails differ, which still needs approval. A person with an email missing on either side needs review.",
				{ exact: true },
			),
		).toBeVisible();

		await turnOn.focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("status")).toHaveText(
			"Same directory is on for ghes.example. Approve the group in review before it maps anyone.",
		);
		await expect(page.getByText("Same directory on ghes.example: On", { exact: true })).toBeVisible();
		await expect(page.getByText("· set by e2e-admin")).toBeVisible();
		await expect(page).toHaveURL(/target=enterprise&org=bitbucket-migration-test/);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		await page.screenshot({
			path: info.outputPath(`ghes-same-directory-on-${width}x${height}.png`),
			fullPage: true,
		});

		await page.getByRole("button", { name: "Turn off" }).click();
		await expect(page.getByRole("status")).toHaveText(
			"Same directory is off for ghes.example. Its pending names need review again.",
		);
		await expect(page.getByText("Same directory on ghes.example: Off", { exact: true })).toBeVisible();
	}
	// A GHEC target has mannequins and no such statement.
	await page.goto("/mannequins?target=ghec");
	await expect(page.getByText(/Same directory/)).toHaveCount(0);
});
