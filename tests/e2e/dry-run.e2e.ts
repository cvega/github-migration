import { expect, test } from "@playwright/test";
import { stringify } from "devalue";

const ready = {
	source: "readable", targetName: "available", visibility: "allowed", status: "ready",
	people: { coverage: "exact", missing: 0, lookupUnavailable: false },
	teams: { coverage: "exact", missing: 0 },
};
const names = ["payments", "ledger", "internal-platform-shared-infrastructure-and-developer-productivity", "billing-ui"];
const repositories = names.map((name, i) => ({
	...ready, sourceRepo: `PLATFORM/${name}`, targetRepo: name,
	...(i === 1 && { status: "blocked", people: { ...ready.people, missing: 2 } }),
	...(i === 2 && { status: "unavailable", targetName: "unavailable", teams: { coverage: "at-least", missing: 0 } }),
}));
for (const width of [1280, 390]) {
	test(`dry run orders problems and repeats the saved selection at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const hydrated = page.waitForRequest("**/api/rate-limits");
		await page.goto("/migrate");
		await hydrated;
		await page.route("**/dry-run/__data.json*", async (route) => {
			const url = route.request().url();
			const id = url.includes("/second/") ? "second" : "first";
			const data = { id, selectionKey: id, source: "Bitbucket Data Center", targetOrg: "engineering", imports: [[names[0]], [names[1]], names.slice(2)],
				repositories: id === "first" ? repositories : repositories.map(row => ({ ...row, ...ready })),
			};
			const response = await route.fetch();
			const payload = await response.json();
			payload.nodes[payload.nodes.length - 1] = { type: "data", data: JSON.parse(stringify(data)), uses: { params: ["id"] } };
			await route.fulfill({ response, status: 200, json: payload });
		});
		await page.evaluate(() => {
			const link = document.createElement("a");
			link.href = "/migrate/batches/first/dry-run";
			document.body.append(link);
			link.click();
			link.remove();
		});
		await expect(page.getByText("2 of 4 repositories are ready")).toBeVisible();
		await expect(page.locator("article h3")).toHaveText(["Import 3", "Import 2", "Import 1"]);
		await expect(page.getByText("People to map", { exact: true })).toBeVisible();
		await expect(page.getByText(/Target name check unavailable.*Team inventory incomplete/)).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		if (process.env.IMPORTS_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.IMPORTS_SCREENSHOT_DIR}/dry-run-${width}.png`, fullPage: true });
		const subset = page.getByRole("button", { name: "Migrate the 2 ready" });
		await expect(page.getByRole("button", { name: "Migrate all 4" })).toBeDisabled();
		await page.route("**/api/migrate/batches", async route => {
			expect(route.request().postDataJSON()).toEqual({ resultId: "first", migrate: "ready", selectionKey: "first" });
			await route.fulfill({ status: 409 });
		});
		await subset.focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("alert")).toContainText("Could not start");
		const expand = page.getByRole("button", { name: "Show all" });
		await expand.focus();
		await page.keyboard.press("Enter");
		await expect(page.getByText("PLATFORM/billing-ui")).toBeVisible();
		const rerun = page.getByRole("button", { name: "Dry run again" });
		await page.route("**/api/migrate/batches/dry-run", route => route.fulfill({ status: 403 }));
		await rerun.click();
		await expect(page.getByRole("alert")).toContainText("Could not repeat");
		await page.route("**/api/migrate/batches/dry-run", async route => {
			expect(route.request().postDataJSON()).toEqual({ resultId: "first" });
			await route.fulfill({ json: { id: "second" } });
		});
		await rerun.click();
		await expect(page).toHaveURL(/\/second\/dry-run$/);
		await expect(page.getByText("4 of 4 repositories are ready")).toBeVisible();
		await page.route("**/api/migrate/batches", async route => {
			expect(route.request().postDataJSON()).toEqual({ resultId: "second", migrate: "all", selectionKey: "second" });
			await route.fulfill({ json: { id: "started" } });
		});
		await page.getByRole("button", { name: "Migrate all 4" }).click();
		await expect(page).toHaveURL(/\/batches\/started$/);
	});
}
