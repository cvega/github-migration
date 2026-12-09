import { expect, test } from "@playwright/test";

// A GHES import that stopped before import because names already exist on GHES
// without a decision. It is a failure with a named cause, never a remote-status review.
test("names each GHES decision a failed import is waiting for", async ({ page }, info) => {
	const browserErrors: string[] = [];
	page.on("console", (message) => {
		if (message.type() === "error" || message.type() === "warning")
			browserErrors.push(`${message.type()}: ${message.text()}`);
	});
	page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));

	for (const [width, height] of [
		[1280, 800],
		[1024, 768],
		[390, 844],
	] as const) {
		await page.setViewportSize({ width, height });
		const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
		await page.goto("/migrate/seed-ghes-decisions");
		await hydrated;

		await expect(page.getByText("Failed: 3 decisions needed", { exact: true })).toBeVisible();
		await expect(
			page.getByText("Nothing was imported. The prepared archive is kept on GHES.", { exact: true }),
		).toBeVisible();
		const alert = page.getByRole("alert");
		await expect(alert).toHaveCount(1);
		await expect(alert.getByRole("heading", { name: "3 names already exist on GHES" })).toBeVisible();
		await expect(alert.getByRole("listitem")).toHaveText([
			"jsmith already exists on ghes.example.",
			"project_admin_access already exists in bitbucket-migration-test.",
			`release-${"automation-".repeat(8)}bot already exists on ghes.example.`,
		]);
		await expect(alert).toContainText("Decide each one in Mappings, then restart from mapping.");

		const mappings = page.getByRole("link", { name: "Open in Mappings" });
		await expect(mappings).toHaveAttribute(
			"href",
			"/mannequins?target=enterprise&org=bitbucket-migration-test",
		);
		const restart = page.getByRole("button", { name: "Restart from mapping" });
		await expect(restart).toBeVisible();
		await expect(page.getByRole("button", { name: "Review remote status" })).toHaveCount(0);
		await expect(page.getByText("Review required")).toHaveCount(0);
		await expect(page.getByText("Recorded failure", { exact: true })).toHaveCount(0);
		await expect(page.getByText("Stopped: 3 names already exist on GHES without a decision", { exact: true })).toBeVisible();

		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		const alertBox = await alert.boundingBox();
		if (!alertBox) throw new Error("Missing decisions alert");
		expect(alertBox.x + alertBox.width).toBeLessThanOrEqual(width);
		await page.screenshot({
			path: info.outputPath(`ghes-decisions-failed-${width}x${height}.png`),
			fullPage: true,
		});
	}

	// Keyboard: the Mappings link and restart action are reachable and open the restart form.
	const mappings = page.getByRole("link", { name: "Open in Mappings" });
	await mappings.focus();
	await expect(mappings).toBeFocused();
	await page.keyboard.press("Tab");
	const restart = page.getByRole("button", { name: "Restart from mapping" });
	await expect(restart).toBeFocused();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog", { name: "Restart from mapping" });
	await expect(dialog).toBeVisible();
	await page.screenshot({ path: info.outputPath("ghes-decisions-restart-390x844.png") });
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	expect(browserErrors).toEqual([]);
});

test("kept standalone export names missing decisions and offers continuation", async ({page}, info) => {
	const {parse,stringify} = await import("devalue");
	const name = "release-" + "automation-".repeat(8) + "bot";
	const hydrated = page.waitForRequest("**/api/rate-limits");
	await page.goto("/migrate");
	await hydrated;
	await page.route("**/migrate/seed-ghes-decisions/__data.json*", async route => {
		const response = await route.fetch();
		const payload = await response.json();
		const node = payload.nodes.at(-1);
		const data = parse(JSON.stringify(node.data));
		data.migration.state = "reconciliation_required";
		data.events = [];
		data.archiveReview = {
			message: `2 people in this export have no decision: jsmith, ${name}. Nothing was uploaded and the export is kept. Decide on them, then continue.`,
			label: "Review 2 people", ready: false,
		};
		node.data = JSON.parse(stringify(data));
		await route.fulfill({response, json:payload});
	});
	await page.evaluate(() => {
		const link = document.createElement("a");
		link.href = "/migrate/seed-ghes-decisions";
		document.body.append(link);
		link.click();
		link.remove();
	});
	const panel = page.getByRole("region",{name:"Archive identity decisions"});
	for (const width of [1440,390]) {
		await page.setViewportSize({width,height:900});
		await expect(panel).toContainText(name);
		const link = panel.getByRole("link",{name:"Review 2 people"});
		await link.focus();
		await expect(link).toBeFocused();
		await expect(panel.getByRole("button",{name:"Continue import"})).toBeDisabled();
		await expect(page.getByRole("button",{name:"Review remote status"})).toHaveCount(0);
		expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		await page.screenshot({path:info.outputPath(`standalone-archive-review-${width}.png`)});
	}
});
