import { seedOperators } from "./fixtures/seed-operators";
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

for (const width of [1440, 390]) test(`assigned readiness approves only for the selected repositories at ${width}px`, async ({ browser }, info) => {
	const { suffix, password } = seedOperators("review-import");
	const context = await browser.newContext({ storageState: undefined, viewport: { width, height: 900 } });
	try {
		const page = await context.newPage();
		await page.goto("/login", {waitUntil:"networkidle"});
		await page.getByLabel("Username").fill(`portal-a-${suffix}`);
		await page.getByLabel("Password").fill(password);
		await page.getByRole("button", { name: "Sign in" }).click();
		await expect(page.getByRole("heading", { name: "Profile, map, and migrate" })).toBeVisible();
		await page.goto("/migrate/new", { waitUntil: "networkidle" });
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		const pick = page.getByLabel(new RegExp(`Select all repositories in PORTALB${suffix} to ghes`));
		await pick.check();
		const advance = async () => {
			await page.getByRole("button", {name:/Continue to/i}).click();
			await button("Continue to readiness").click();
		};
		let reviewId = "";
		const sourceIdentity = "fixture-identity";
		let approved = "";
		let expired = false;
		let teamBlocked = false;
		let cloud = false;
		const approval = Promise.withResolvers<void>();
		const pending = Promise.withResolvers<void>();
		const requests: unknown[] = [];
		await page.route("**/api/migrate/batches/preview", async route => {
			const body = route.request().postDataJSON();
			requests.push(body);
			if (cloud) return route.fulfill({json:{repositoryCount:1,imports:[]}});
			if (body.review) {
				reviewId = crypto.randomUUID();
				approved = "";
			}
			if (body.reviewId && (expired || reviewId !== body.reviewId)) return route.fulfill({status:403,json:{error:"Review mappings again."}});
			if (body.person) {
				if (!["Octo","octocat"].includes(body.person.login)) return route.fulfill({status:403,json:{error:"Review mappings again."}});
				approved = body.person.action === "approve" ? body.person.login : "";
				if (approved) {
					pending.resolve();
					await approval.promise;
				}
				return route.fulfill({json:{candidate:{login:body.person.login}}});
			}
			if (teamBlocked) return route.fulfill({json:{
				repositoryCount:1, imports:[],
				decisions:{complete:width === 1440, message:"Ask an administrator to approve people. This selection may include team memberships.",
					left:{mode:"suspended",heading:"1 person who left needs a suspended account on GHES"},
					manual:"1 person and 0 teams in this batch need a decision"},
				...(body.review && {reviewId,people:[
					{sourceIdentity, login:"other", result:"same-login",targetLogin:"other",editable:false},
					{sourceIdentity:"policy", login:"former", result:"needs-suspended-account",editable:false},
				]}),
			}});
			const done = approved && body.reviewId === reviewId;
			const targetRepo = body.projects[0].repos[0];
			const sourceRepo = `PORTAL${targetRepo.startsWith("private-a") ? "A" : "B"}${suffix}/${targetRepo}`;
			const imports = done && body.groupRepositories
				? [{sizeBytes:1024,oversized:false,repositories:[{sourceRepo,targetRepo,sizeBytes:1024}]}] : [];
			await route.fulfill({json:{
				repositoryCount:1, imports,
				decisions:{complete:true, message:done ? null : "1 person and 0 teams in this batch need a decision"},
				...((body.review || body.reviewId) && {reviewId,people:[
					{sourceIdentity, login:"octocat", result:done ? "assigned" : "same-login", targetLogin:done ? approved : "octocat", editable:true},
					{sourceIdentity:"policy",login:"former",result:"ghost",targetLogin:"ghost",editable:false},
				]}),
			}});
		});
		await advance();
		await expect(page.getByText(/1 person and 0 teams/)).toBeVisible();
		await page.screenshot({path:info.outputPath("readiness.png"),fullPage:true});
		await button("Review mappings").press("Enter");
		await expect(page.getByRole("dialog")).toContainText("Same login");
		await expect(page.getByRole("dialog")).not.toContainText("Ask an administrator");
		await expect(button("Approve for this migration")).toBeEnabled();
		await button("Change").click();
		const login = page.getByLabel("Existing GHES login");
		await login.fill("missing");
		await button("Look up").click();
		await expect(page.getByRole("dialog")).toContainText("Could not verify");
		await login.fill("Octo");
		await button("Look up").press("Enter");
		const approve = button("Approve for this migration");
		await expect(approve).toBeEnabled();
		await login.fill("another");
		await expect(approve).toHaveCount(0);
		await login.fill("Octo");
		await login.press("Enter");
		await approve.focus();
		expect(await page.getByRole("dialog").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
		await page.screenshot({path:info.outputPath("review.png")});
		await approve.press("Enter");
		await pending.promise;
		try {
			await expect(button("Back to readiness")).toBeDisabled();
			await expect(login).toBeDisabled();
			await expect(button("Start migration")).toBeDisabled();
		} finally { approval.resolve(); }
		await expect(page.getByText("All people and teams are mapped")).toBeVisible();
		await expect(page.getByText("1 repository in 1 import")).toBeVisible();
		await expect(button("Review mappings")).toBeFocused();
		await page.screenshot({path:info.outputPath("ready.png"),fullPage:true});
		const selection = requests[0] as object;
		expect(requests.at(-2)).toEqual({...selection,reviewId,person:{action:"approve",sourceIdentity,login:"Octo"}});
		expect(requests.at(-1)).toEqual({...selection,reviewId});
		let dryRun;
		await page.route("**/api/migrate/batches/dry-run", async route => {
			dryRun = route.request().postDataJSON();
			await route.fulfill({status:403,json:{error:"Fixture stopped dry run"}});
		});
		await button("Dry run").click();
		await expect(page.getByRole("alert")).toContainText("Fixture stopped dry run");
		expect(dryRun).toEqual(selection);
		let launch;
		let admit = false;
		const id = `owned-import-${suffix}`;
		await page.route("**/api/migrate/batches", async route => {
			launch = route.request().postDataJSON();
			if (admit) return route.fulfill({status:201,json:{id}});
			await route.fulfill({status:403,json:{error:"Review mappings again."}});
		});
		await button("Start migration").click();
		await expect(button("Review mappings again")).toBeVisible();
		expect(launch).toEqual({...selection,reviewId});
		await expect(button("Start migration")).toBeDisabled();
		approved = "";
		await button("Review mappings again").click();
		await expect(button("Change")).toBeVisible();
		expect(requests.at(-1)).toEqual({...selection, review:true});
		expired = true;
		await button("Approve for this migration").click();
		await expect(button("Review mappings again")).toBeVisible();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await button("Back").click();
		await button("Back").click();
		await expect(pick).toBeChecked();
		await pick.uncheck();
		teamBlocked = true;
		await page.getByLabel(new RegExp(`Select all repositories in PORTALA${suffix} to ghes`)).check();
		await advance();
		await expect(button("Review mappings")).toBeVisible();
		expect(requests.at(-1)).not.toHaveProperty("reviewId");
		expect(requests.at(-1)).not.toEqual(selection);
		await expect(page.getByText(/This selection may include team memberships/)).toBeVisible();
		await expect(page.getByRole("link",{name:"Choose in Setup"})).toHaveCount(0);
		await button("Review mappings").click();
		await expect(page.getByRole("dialog")).toContainText("An administrator must create a suspended account");
		await expect(button("Change")).toHaveCount(0);
		await expect(button("Approve for this migration")).toHaveCount(0);
		await expect(page.getByRole("dialog")).not.toContainText("octocat");
		await page.screenshot({path:info.outputPath("administrator.png")});
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(button("Start migration")).toBeDisabled();

		teamBlocked = expired = false;
		await button("Back").click();
		await button("Back").click();
		const serverPick = page.getByLabel(new RegExp(`Select all repositories in PORTALA${suffix} to ghes`));
		const cloudPick = page.getByLabel(new RegExp(`Select all repositories in PORTALA${suffix} to github.com`));
		await serverPick.uncheck();
		await cloudPick.check();
		cloud = true;
		await advance();
		await expect(page.getByRole("heading", {name:"Ready to launch"})).toBeVisible();
		await expect(button("Review mappings")).toHaveCount(0);
		expect(requests.at(-1)).not.toHaveProperty("reviewId");
		await button("Back").click();
		await button("Back").click();
		await cloudPick.uncheck();
		await serverPick.check();
		cloud = false;
		await advance();
		await expect(button("Review mappings")).toBeVisible();
		const nextSelection = requests.at(-1) as object;
		await button("Review mappings").click();
		await button("Approve for this migration").click();
		await expect(button("Start migration")).toBeEnabled();
		await page.getByRole("switch").press("Space");
		await expect(page.getByText(/1 person and 0 teams/)).toBeVisible();
		expect(requests.at(-1)).toEqual({...nextSelection,groupRepositories:false});
		await expect(button("Start migration")).toBeDisabled();
		await button("Review mappings").click();
		await button("Approve for this migration").click();
		admit = true;
		await button("Start migration").click();
		await expect(page).toHaveURL(new RegExp(`/migrate/batches/${id}$`));
		expect(launch).toEqual({...nextSelection,groupRepositories:false,reviewId});
	} finally { await context.close(); }
});
