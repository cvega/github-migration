import { type APIRequestContext, expect, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

async function saveVisibility(request: APIRequestContext, origin: string, allowed: string[], preselected: string) {
	const fields = new URLSearchParams({ connection: JSON.stringify(["ghec", "https://api.github.com"]), preselected });
	for (const option of allowed) fields.append("allowed", option);
	const response = await request.post("/setup?/visibility", {
		data: fields.toString(),
		headers: { "content-type": "application/x-www-form-urlencoded", origin, accept: "application/json" },
	});
	expect((await response.json()).type).toBe("success");
}

test.afterEach(async ({ request, baseURL }) => {
	await saveVisibility(request, new URL(baseURL!).origin, ["private", "internal", "public"], "private");
});

for (const mode of ["single", "batch"] as const) {
	test(`${mode} migration distinguishes destination writes from source handling`, async ({ page }, info) => {
		const allowed = mode === "batch" ? ["internal"] : ["private", "internal"];
		await saveVisibility(page.request, new URL(info.project.use.baseURL!).origin, allowed, "internal");
		const posts: { path: string; body: unknown }[] = [];
		await page.route("**/api/migrate**", (route) => {
			const request = route.request();
			if (request.method() !== "POST") return route.continue();
			posts.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() });
			return route.fulfill({ status: 409, json: { error: "Fixture intercepted launch" } });
		});
		await page.route("**/api/rate-limits", route => route.fulfill({ json: {} }));
		const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
		await page.goto("/migrate/new");
		await hydrated;
		await page.getByText("GitHub", { exact: true }).click();
		await page.getByRole("button", { name: /GitHub Enterprise Cloud/ }).click();
		await expect(page.getByText("This route has not been verified end to end.")).toBeVisible();
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		if (mode === "batch") {
			await page.getByRole("button", { name: "Batch", exact: true }).click();
			await page.getByLabel(/Repository list/).fill("api\nweb");
		} else {
			await page.getByRole("button", { name: "Single repository" }).click();
			await page.getByLabel(/Repository name/).fill("api");
		}
		await page.getByRole("button", { name: "Continue to source access" }).click();
		await expect(page.getByLabel("Personal access token", { exact: true })).toHaveCount(0);
		await page.getByRole("button", { name: "Continue to target" }).click();
		await expect(page.getByLabel("Personal access token", { exact: true })).toHaveCount(0);
		await expect(page.getByText("Administrator-managed credentials", {exact: true})).toBeVisible();
		await expect(page.locator('input[type="password"], textarea')).toHaveCount(0);
		if (mode === "batch") {
			await expect(page.getByRole("group", {name:"Repository visibility"})).toHaveCount(0);
		}
		if (mode === "single") {
			await expect(page.getByRole("radio")).toHaveCount(2);
			await expect(page.getByRole("radio", {name:"Internal"})).toBeChecked();
			await expect(page.getByRole("radio", {name:"Public"})).toHaveCount(0);
			await page.getByLabel(/Target repository name/).fill("enterprise-platform-repository-with-a-long-destination-name");
			for (const width of [1280, 390]) {
				await page.setViewportSize({ width, height: 850 });
				await page.getByLabel(/Target repository name/).focus();
				await page.keyboard.press("Tab");
				await expect(page.getByRole("radio", {checked:true})).toBeFocused();
				expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
				await page.screenshot({ path: info.outputPath(`destination-${width}.png`), fullPage: true });
			}
		}
		if (mode === "single") {
			await page.getByRole("radio", {name:"Internal"}).press("ArrowLeft");
		} else {
			for (const width of [1280, 390]) {
				await page.setViewportSize({width,height:850});
				await page.screenshot({path:info.outputPath(`destination-fixed-${width}.png`), fullPage:true});
			}
		}
		await page.getByRole("button", { name: "Continue to options" }).click();

		const unlocked = page.getByRole("button", { name: /Keep source unlocked.*Do not lock or archive/ });
		const lock = page.getByRole("button", { name: /Lock and archive source.*Archive after success/ });
		const writes = page.getByText("Both choices write repository data to the destination.");
		const form = page.locator("form").filter({ has: writes });
		await expect(writes).toBeVisible();
		await expect(form).not.toContainText(/dry[- ]run/i);
		await expect(unlocked).toHaveAttribute("aria-pressed", "true");
		await lock.click();
		await page.getByRole("button", { name: "Continue to readiness" }).click();
		await expect(writes).toBeVisible();
		await expect(form).not.toContainText(/dry[- ]run/i);
		await expect(lock).toHaveAttribute("aria-pressed", "true");

		const selected = mode === "single" ? "Private" : "Internal";
		await expect(page.getByText("Visibility: " + selected)).toBeVisible();
		for (const width of [1280, 390]) {
			await page.setViewportSize({width,height:850});
			await page.getByText("Visibility: " + selected).scrollIntoViewIfNeeded();
			await page.screenshot({path:info.outputPath(`review-${mode}-${width}.png`)});
		}
		const launch = page.getByRole("button", { name: mode === "batch" ? "Start batch migration" : "Start migration", exact: true });
		await launch.click();
		const dialog = page.getByRole("dialog", { name: "Confirm source lock and archive" });
		await expect(dialog).toContainText("write repository data to the destination");
		await expect(dialog).toContainText("archived as read-only after its migration succeeds");
		expect(posts).toHaveLength(0);
		await dialog.getByRole("button", { name: "Confirm and start" }).click();
		await expect(dialog.getByRole("alert")).toHaveText("Fixture intercepted launch");
		await dialog.getByRole("button", { name: "Go back" }).click();
		await unlocked.click();
		await launch.click();
		await expect(page.getByRole("alert")).toHaveText("Fixture intercepted launch");
		const path = mode === "batch" ? "/api/migrate/batches" : "/api/migrate";
		expect(posts).toMatchObject([
			{ path, body: { targetRepoVisibility:selected.toLowerCase(), lockSource: true, archiveSource: true } },
			{ path, body: { targetRepoVisibility:selected.toLowerCase(), lockSource: false, archiveSource: false } },
		]);
	});
}

test.describe("restart visibility", () => {
	test.beforeAll(async ({request}) => {
		const response = await request.post("/api/migrate/seed-e2e-reconciliation/confirm-restart", {
			data: {confirmation:"target-review/repository-review"},
		});
		expect(response.ok()).toBe(true);
	});
	for (const allowed of [["private", "internal"], ["internal"]]) {
		test(`restart dialogs apply a policy with ${allowed.length} allowed options`, async ({page, baseURL}, info) => {
			await page.route("**/api/rate-limits", route => route.fulfill({json:{}}));
			await saveVisibility(page.request, new URL(baseURL!).origin, allowed, "internal");
			for (const [path, button, capture] of [
				["/migrate/seed-e2e-gitlab-failed", "Restart", "restart"],
				["/migrate/batches/seed-restart-batch", "Restart 1 Failed", "batch-restart"],
			] as const) {
				const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
				await page.goto(path);
				await hydrated;
				await page.getByRole("button", {name:button, exact:true}).click();
				const dialog = page.getByRole("dialog");
				await expect(dialog.getByRole("checkbox", {name:"Use each migration's saved options"})).toBeChecked();
				if (allowed.length === 1) {
					await expect(dialog.getByRole("group", {name:"Repository visibility"})).toHaveCount(0);
				} else {
					await expect(dialog.getByRole("radio")).toHaveCount(2);
					await expect(dialog.getByRole("radio", {name:"Internal"})).toBeChecked();
				}
				for (const width of [1280,390]) {
					await page.setViewportSize({width,height:844});
					await page.screenshot({path:info.outputPath(`${capture}-${allowed.length}-${width}.png`)});
				}
			}
		});
	}
});

for (const width of [1280, 390]) {
	test(`selected route notice fits at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 850 });
		await page.route("**/api/rate-limits", route => route.fulfill({ json: {} }));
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
		await expect(page.getByRole("textbox", { name: /Repository list/ })).toBeVisible();
		await page.getByRole("button", { name: "Choose from projects" }).click();
		await expect(page.getByRole("checkbox", { name: "Select all repositories in test-source-org" })).toBeDisabled();
		await expect(page.getByText("Not profiled yet. Profile it to choose its repositories.")).toBeVisible();
		await page.getByRole("button", { name: "Single repository" }).click();
		await page.getByLabel(/Repository name/).fill("api");
		await page.getByRole("button", { name: "Continue to source access" }).click();
		await page.getByRole("button", { name: "Continue to target" }).click();
		await expect(page.getByLabel(/Target repository name/)).toBeVisible();
		await expect(page.getByText("Administrator-managed credentials", { exact: true })).toBeVisible();
	});
}

test("selects the configured GHES destination and its listed organization", async ({ page }) => {
	await page.route("**/api/rate-limits", route => route.fulfill({ json: {} }));
	const hydrated = page.waitForRequest("**/api/rate-limits");
	await page.goto("/migrate/new");
	await hydrated;
	await page.getByText("Bitbucket Cloud", { exact: true }).click();
	const target = page.getByRole("button", { name: /GitHub Enterprise Server/ });
	await expect(target).toBeEnabled();
	await target.press("Enter");
	await expect(target).toHaveAttribute("aria-pressed", "true");
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	await page.getByRole("button", { name: "Single repository" }).click();
	await page.getByLabel(/Source repository/).fill("platform/payments-api");
	await page.getByRole("button", { name: "Continue to source access" }).click();
	await page.getByRole("button", { name: "Continue to target" }).click();
	await expect(page.locator('[data-migration-field="targetOrganization"]')).toContainText("bitbucket-migration-test");
	await expect(page.getByText("Administrator-managed credentials", { exact: true })).toBeVisible();
});

for (const width of [1280, 390]) {
	test(`batch project selection includes all 200 repositories at ${width}px`, async ({ page }, info) => {
		await page.setViewportSize({ width, height: 844 });
		await page.route("**/api/rate-limits", route => route.fulfill({ json: {} }));
		const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
		await page.goto("/migrate/new");
		await hydrated;
		await page.getByText("Bitbucket Cloud", { exact: true }).click();
		await page.getByRole("button", { name: /GitHub Enterprise Cloud/ }).press("Enter");
		await expect(page.getByText("This route has not been verified end to end.")).toBeVisible();
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		const mode = page.getByRole("group", { name: "Migration type" });
		await expect(mode.getByRole("button", { name: "Batch", exact: true })).toHaveAttribute("aria-pressed", "true");
		const pasteAction = page.getByRole("button", { name: "Paste a list" });
		if (width === 1280) {
			const batchBox = (await mode.getByRole("button", { name: "Batch", exact: true }).boundingBox())!;
			const pasteBox = (await pasteAction.boundingBox())!;
			expect(pasteBox.x).toBeGreaterThan(batchBox.x + batchBox.width);
			expect(Math.abs(pasteBox.y + pasteBox.height / 2 - batchBox.y - batchBox.height / 2)).toBeLessThan(2);
		}
		await page.getByRole("button", { name: "Continue to source access" }).click();
		await expect(page.getByText("Select at least one repository.")).toBeVisible();
		const search = page.getByRole("searchbox", { name: "Search projects" });
		await expect(search).toBeFocused();
		await search.fill("unknown");
		await expect(page.getByText("No matches.")).toBeVisible();
		await search.clear();

		await page.getByRole("button", { name: /^components/ }).press("Enter");
		const repoSearch = page.getByRole("searchbox", { name: "Search repositories" });
		await repoSearch.fill("service-");
		await expect(page.getByText("Showing 5 of 199 matching.")).toBeVisible();
		await page.getByRole("button", { name: "Select 199 matching" }).press("Space");
		await expect(page.getByRole("checkbox", { name: "Select all repositories in components" })).toBeChecked();
		await page.getByRole("button", { name: "Clear 199 matching" }).click();
		await expect(page.getByRole("checkbox", { name: "Select all repositories in components" })).not.toBeChecked();
		await page.getByRole("button", { name: "Select 199 matching" }).click();
		await page.getByRole("button", { name: /^platform/ }).click();
		await page.getByRole("checkbox", { name: /legacy-web-with-a-long/ }).press("Space");
		await expect(page.getByRole("checkbox", { name: "Select all repositories in platform" })).toBeChecked({ indeterminate: true });
		const selected = page.getByRole("complementary", { name: "Selected repositories" });
		await expect(selected.getByText("200 repositories")).toBeVisible();
		await expect(selected.getByText(/from 2 projects, ≥/)).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.screenshot({ path: info.outputPath("project-picker.png"), fullPage: true });

		await search.fill("platform");
		await page.getByRole("searchbox", { name: "Search repositories" }).fill("legacy");
		await search.press("Enter");
		await expect(search).toBeVisible();
		await pasteAction.press("Enter");
		const chooseAction = page.getByRole("button", { name: "Choose from projects" });
		await expect(chooseAction).toBeFocused();
		const paste = page.getByRole("textbox", { name: /Repository list/ });
		await paste.fill("platform/payments-api");
		await expect(page.getByText("1 valid")).toBeVisible();
		await page.screenshot({ path: info.outputPath("paste-list.png"), fullPage: true });

		const single = mode.getByRole("button", { name: "Single repository" });
		const batch = mode.getByRole("button", { name: "Batch", exact: true });
		await single.press("Space");
		const singleRepo = page.getByLabel(/Source repository/);
		await singleRepo.fill("platform/one-repository");
		await batch.press("Enter");
		await expect(paste).toHaveValue("platform/payments-api");
		await chooseAction.press("Space");
		await expect(pasteAction).toBeFocused();
		await expect(search).toHaveValue("platform");
		await expect(repoSearch).toHaveValue("legacy");
		await page.getByRole("button", { name: "Continue to source access" }).click();
		await expect(page.getByText("Administrator-managed credentials")).toBeVisible();
		await page.getByRole("button", { name: "Back", exact: true }).click();
		await expect(selected.getByText("200 repositories")).toBeVisible();
		await expect(search).toHaveValue("platform");
		await expect(repoSearch).toHaveValue("legacy");
		await pasteAction.press("Enter");
		await expect(paste).toHaveValue("platform/payments-api");
		await single.press("Enter");
		await expect(singleRepo).toHaveValue("platform/one-repository");
	});
}
