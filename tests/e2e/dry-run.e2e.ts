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
			const data = { assignedPath: id === "first" ? { source: "GitLab · gitlab.example", destination: "ghes.example / engineering" } : undefined, id, selectionKey: id, source: "GitLab", targetOrg: "engineering", imports: [[names[0]], [names[1]], names.slice(2)],
				repositories: id === "first" ? repositories.map((row,i)=>({...row,shareAccess:i===2?"unavailable":"limited"})) : repositories.map(row => ({ ...row, ...ready })),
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
		await expect(page.getByText(/GitLab may hide shared groups/)).toBeVisible();
		await expect(page.getByText(/Run a new profile/)).toBeVisible();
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
		const review = page.getByRole("button", { name: "Review mappings" });
		const person = { sourceIdentity: "identity", login: "source", editable: true, result: "needs-choice" };
		let approved = false;
		const refreshed = repositories.map(row => ({ ...row, ...ready }));
		await page.route("**/api/migrate/batches/preview", async route => {
			const body = route.request().postDataJSON();
			expect(body.resultId).toBe("first");
			expect(body.projects).toBeUndefined();
			if (body.review) expect(body.reviewId).toBeUndefined();
			else expect(body.reviewId).toBe("review");
			if (body.person) {
				expect(body.person.login).toBe("existing");
				approved = body.person.action === "approve";
				return route.fulfill({ json: { candidate: { login: "existing" } } });
			}
			await route.fulfill({ json: {
				reviewId: "review", decisions: { message: approved ? null : "1 person needs a decision" },
				people: [approved ? { ...person, result: "assigned", targetLogin: "existing" } : person],
				result: { repositories: approved ? refreshed : repositories, selectionKey: "changed" },
			} });
		});
		await review.focus();
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog");
		await expect(dialog.getByText(/ghes.example/)).toBeVisible();
		await dialog.getByText("Selected repositories (4)").click();
		await expect(dialog.getByText(/internal-platform/)).toBeVisible();
		await dialog.getByRole("button", { name: "Change" }).click();
		await dialog.getByLabel("Existing GHES login").fill("existing");
		await page.keyboard.press("Enter");
		await expect(dialog.getByText("Map to @existing")).toBeVisible();
		expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
		if (process.env.IMPORTS_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.IMPORTS_SCREENSHOT_DIR}/review-${width}.png` });
		await dialog.getByRole("button", { name: "Approve for this migration" }).click();
		await expect(page.getByText("4 of 4 repositories are ready")).toBeVisible();
		await expect(review).toBeFocused();
		if (process.env.IMPORTS_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.IMPORTS_SCREENSHOT_DIR}/approved-${width}.png`, fullPage: true });
		await page.route("**/api/migrate/batches", async route => {
			expect(route.request().postDataJSON()).toEqual({ resultId: "first", selectionKey: "changed", reviewId: "review", migrate: "all" });
			await route.fulfill({ status: 403 });
		});
		await page.getByRole("button", { name: "Migrate all 4" }).click();
		await expect(page.getByRole("button", { name: "Review mappings again" })).toBeVisible();
		await expect(page.getByText("2 of 4 repositories are ready")).toBeVisible();
		await expect(page.getByText(/GitLab may hide shared groups/)).toBeVisible();
		await expect(page.getByText(/Run a new profile/)).toBeVisible();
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
		await expect(review).toHaveCount(0);
		await expect(page.getByText("4 of 4 repositories are ready")).toBeVisible();
		await page.route("**/api/migrate/batches", async route => {
			expect(route.request().postDataJSON()).toEqual({ resultId: "second", migrate: "all", selectionKey: "second" });
			await route.fulfill({ json: { id: "started" } });
		});
		await page.getByRole("button", { name: "Migrate all 4" }).click();
		await expect(page).toHaveURL(/\/batches\/started$/);
	});
}

for (const width of [1280, 390]) {
	test(`refreshes archive mappings without repeating dry run at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const hydrated = page.waitForRequest("**/api/rate-limits");
		await page.goto("/migrate");
		await hydrated;
		let mapped = false;
		let dryRunRequests = 0;
		await page.route("**/api/migrate/batches/dry-run", async (route) => {
			dryRunRequests++;
			await route.abort();
		});
		await page.route("**/dry-run/__data.json*", async (route) => {
			const response = await route.fetch();
			const data = {
				id: "archive-review", source: "GitLab", targetOrg: "engineering",
				selectionKey: mapped ? "mapped" : "unmapped", imports: [[names[2]]],
				repositories: [{ ...repositories[2], ...ready, ...(mapped ? {} : { status: "blocked", people: { ...ready.people, missing: 1 } }) }],
				archiveMappingReview: mapped ? [] : [{ repositories: [`PLATFORM/${names[2]}`], unresolved: [{ kind: "user", name: "migration-commenter" }] }],
				archiveMappingsUrl: "/mannequins?target=fixture&org=engineering",
			};
			const payload = await response.json();
			payload.nodes[payload.nodes.length - 1] = { type: "data", data: JSON.parse(stringify(data)), uses: { params: ["id"] } };
			await route.fulfill({ response, status: 200, json: payload });
		});
		await page.evaluate(() => {
			const link = document.createElement("a");
			link.href = "/migrate/batches/archive-review/dry-run";
			document.body.append(link);
			link.click();
			link.remove();
		});
		await expect(page.getByRole("region", { name: "Mappings from the dry run" })).toContainText("migration-commenter");
		await expect(page.getByRole("link", { name: "Open Mappings" })).toHaveAttribute("href", "/mannequins?target=fixture&org=engineering");
		await expect(page.getByRole("button", { name: "Migrate all 1" })).toBeDisabled();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		if (process.env.IMPORTS_SCREENSHOT_DIR)
			await page.screenshot({ path: `${process.env.IMPORTS_SCREENSHOT_DIR}/archive-review-${width}.png`, fullPage: true });
		mapped = true;
		await page.getByRole("button", { name: "Refresh saved mappings" }).press("Enter");
		await expect(page.getByRole("region", { name: "Mappings from the dry run" })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Migrate all 1" })).toBeEnabled();
		expect(dryRunRequests).toBe(0);
	});
}
