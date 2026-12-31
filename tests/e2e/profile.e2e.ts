import { Database } from "bun:sqlite";
import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
	test(`shows the Bitbucket Data Center profile scope at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 844 });
		await page.route("**/api/profile/queue?provider=bitbucket-server", route => route.fulfill({ json: { pending: 0, failed: 0 } }));
		const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
		await page.goto("/profile");
		await hydrated;
		await page.getByRole("button", { name: "New profile" }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("radio", { name: /Bitbucket Data Center/ }).check();
		const sources = dialog.getByRole("group", { name: "Source", exact: true });
		await expect(sources.getByRole("radio")).toHaveCount(2);
		await expect(sources.getByRole("radio", { name: /GitHub Enterprise Server/ })).toBeVisible();
		await expect(sources.getByText("Setup required")).toHaveCount(0);
		const bitbucket = sources.getByRole("radio", { name: /Bitbucket Data Center/ });
		await bitbucket.focus();
		await bitbucket.press("ArrowLeft");
		await expect(sources.getByRole("radio", { name: /GitHub Enterprise Server/ })).toBeChecked();
		await bitbucket.press("Space");
		await expect(dialog.getByRole("radio", { name: "Every project" })).toBeChecked();
		await expect(dialog.getByText("Profiles every project this source's credentials can reach. No migrations are started.")).toBeVisible();
		if (width === 390) {
			expect(await dialog.boundingBox()).toMatchObject({ width: 390, height: 844 });
			expect((await dialog.getByRole("button", { name: "Start profile" }).boundingBox())?.height).toBe(44);
		}
		await dialog.screenshot({ path: testInfo.outputPath(`source-picker-${width}.png`) });
		const oneProject = dialog.getByLabel("One project");
		await oneProject.focus();
		await oneProject.press("Space");
		await expect(dialog.getByLabel("Project key", { exact: true })).toBeVisible();
		await dialog.getByLabel("Project key", { exact: true }).fill("LONG_PROJECT_KEY_1234567890");
		expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
		await dialog.screenshot({ path: testInfo.outputPath(`new-profile-${width}.png`) });
	});
}

test("starts enterprise profiling without selecting or loading individual namespaces", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
	await page.route("**/api/profile/queue?provider=bitbucket-server", route => route.fulfill({json:{pending:0,failed:0}}));
	await page.route("**/api/profile/queue", route => route.fulfill({status:202,json:{added:12,discovered:12,found:14,outOfScope:2,scopeNotice:"2 of 14 Bitbucket Server projects found are outside the configured scope (BITBUCKET_SOURCE_PROJECTS)."}}));
	await page.goto("/profile");
	await hydrated;
	await page.getByRole("button",{name:"New profile"}).click();
	await page.getByRole("dialog").getByRole("radio", { name: /Bitbucket Data Center/ }).check();
	const submitted=page.waitForRequest(request=>request.url().endsWith("/api/profile/queue") && request.method()==="POST");
	await page.getByRole("button",{name:"Start profile"}).click();
	expect((await submitted).postDataJSON()).toEqual({sourceProvider:"bitbucket-server",sourceApiUrl:"https://bitbucket.invalid/rest/api/1.0",scope:"enterprise",enterprise:""});
	const feedback = page.getByRole("main").getByRole("status").filter({ hasText: "12 profiles queued." });
	await expect(feedback).toContainText("2 of 14 Bitbucket Server projects found are outside the configured scope (BITBUCKET_SOURCE_PROJECTS).");
	await expect(page.locator("main header").getByRole("status")).toHaveCount(0);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("explains an enterprise discovery that is entirely outside the configured scope", async ({ page }) => {
	const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
	await page.route("**/api/profile/queue?provider=bitbucket-server", route => route.fulfill({json:{pending:0,failed:0}}));
	const error = "Discovery found 16 Bitbucket Server projects, but all are outside the configured scope (BITBUCKET_SOURCE_PROJECTS). No profiles queued.";
	await page.route("**/api/profile/queue", route => route.fulfill({status:422,json:{error,found:16,outOfScope:16}}));
	await page.goto("/profile");
	await hydrated;
	await page.getByRole("button",{name:"New profile"}).click();
	await page.getByRole("dialog").getByRole("radio", { name: /Bitbucket Data Center/ }).check();
	await page.getByRole("button",{name:"Start profile"}).click();
	await expect(page.getByRole("dialog").getByRole("alert")).toHaveText(error);
});

for (const width of [1280, 390]) {
	test(`shows the namespace discovery failure and retry fallback at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 844 });
		const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
		await page.route("**/api/profile/queue?provider=bitbucket-server", route =>
			route.fulfill({ json: { pending: 0, failed: 0 } }));
		const discovery = "**/api/profile/discover?provider=bitbucket-server&cursor=0&sourceApiUrl=**";
		const error = "The Bitbucket Server TLS certificate is not trusted by the dashboard. Check the certificate chain or trusted CA bundle.";
		await page.route(discovery, route =>
			route.fulfill({ status: 502, json: { error, reason: "tls_untrusted" } }));
		await page.goto("/profile");
		await hydrated;
		await page.getByRole("button", { name: "New profile" }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("radio", { name: /Bitbucket Data Center/ }).check();
		await dialog.getByRole("radio", { name: "One project" }).check();
		const project = dialog.getByRole("combobox", { name: "project key" });
		const projectKey = "LONG_PROJECT_KEY_FOR_REPOSITORY_INVENTORY_2026";
		await project.fill(projectKey);
		const discover = dialog.getByRole("button", { name: "Discover namespaces" });
		await discover.focus();
		await discover.press("Enter");
		const alert = dialog.getByRole("alert");
		await expect(alert).toBeVisible();
		await dialog.screenshot({ path: testInfo.outputPath("discovery-error.png") });
		await expect(alert).toHaveText(error);

		await page.unroute(discovery);
		await page.route(discovery, route =>
			route.fulfill({ status: 503, contentType: "text/plain", body: "Upstream response" }));
		await discover.click();
		await expect(alert).toHaveText("Discovery failed (HTTP 503). Check source read access and try again.");
		await expect(project).toHaveValue(projectKey);
		expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
	});
}

test("reviews and filters a completed source profile", async ({ page }) => {
	const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
	await page.goto("/profile");
	await hydrated;

	await expect(page.getByRole("heading", { name: "Source profiles", exact: true })).toBeVisible();
	await expect(page.locator("summary").filter({hasText:"e2e-source"})).toContainText("2/2 repos");
	await expect(page.locator("summary").filter({hasText:"platform/products/services"})).toContainText(
		"At least 2 projects",
	);
	const search=page.getByRole("searchbox");
	await search.fill("BITBUCKET platform");
	await expect(page.locator("main details")).toHaveCount(1);
	await expect(page.locator("main summary")).toContainText("2 repositories");
	await search.fill("does-not-exist");
	await expect(page.getByText(/No matching profiles/)).toBeVisible();
	await search.fill("");
	await page.locator("summary").filter({hasText:"e2e-source"}).click();

	await page.getByRole("link", { name: /e2e-source/ }).click();
	await expect(page).toHaveURL(/\/profile\/seed-e2e-profile$/);
	await expect(page.getByRole("heading", { name: /e2e-source/ })).toBeVisible();
	await expect(page.getByRole("heading", { name: "Migration readiness" })).toBeVisible();
	const profileDetails = page.locator("details").filter({
		has: page.getByText("Profile details", { exact: true }),
	});
	await expect(profileDetails).not.toHaveAttribute("open", "");
	await profileDetails.locator("summary").click();
	await expect(page.getByRole("heading", { name: "Migration scale" })).toBeVisible();

	const filtered = page.waitForResponse((response) => {
		const url = new URL(response.url());
		return (
			url.pathname === "/api/profile/seed-e2e-profile" &&
			url.searchParams.get("readiness") === "blockers"
		);
	});
	await page.getByLabel("Filter by readiness").selectOption("blockers");
	expect((await filtered).ok()).toBe(true);

	const blockedRepo = page.getByRole("button", { name: "blocked-repo" });
	await expect(blockedRepo).toBeVisible();
	await expect(page.getByRole("button", { name: "ready-repo" })).toHaveCount(0);
	await blockedRepo.click();
	await expect(blockedRepo).toHaveAttribute("aria-expanded", "true");
	await expect(page.getByText("Git repository concerns")).toBeVisible();
	await expect(page.getByText(/The size of the largest blob object: 114 MiB/)).toBeVisible();
	await expect(page.getByRole("listitem").getByText("refs/heads/main:fixtures/archive.bin")).toBeVisible();
	await page.locator("summary").filter({ hasText: "All Git measurements" }).click();
	await expect(page.getByText("Total number of distinct commit objects")).toBeVisible();
	await expect(page.getByText("18,420")).toBeVisible();
	await expect(page.getByText("Total size of distinct blob objects")).toBeVisible();
	await expect(page.getByText("1.0 GiB")).toBeVisible();

	await page.getByLabel("Filter by readiness").selectOption("all");
	const readyRepo = page.getByRole("button", { name: "ready-repo" });
	await readyRepo.click();
	await expect(page.getByText("Fixture clone failure")).toBeVisible();
	await expect(page.getByRole("button", { name: "Retry repository" })).toBeVisible();
});

for (const width of [1280, 768, 390]) {
	test(`renders a GitLab profile whose metrics were malformed at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 844 });
		const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
		const response = await page.goto("/profile/seed-e2e-gitlab-profile");
		await hydrated;
		expect(response?.status()).toBe(200);
		await expect(page.getByRole("region", { name: "People and teams", exact: true })).toContainText("3+ people · teams count unavailable");
		await expect(page.getByText("Counts by repository")).toHaveCount(0);
		const contents = page.getByRole("heading", { name: "Repository contents" }).locator("..");
		await expect(contents.getByText("Tags", { exact: true }).locator("..").getByText("Unavailable", { exact: true })).toBeVisible();
		await expect(contents.getByText("Commits", { exact: true }).locator("..").getByText("42", { exact: true })).toBeVisible();
		await expect(contents.getByText("GitLab CI to convert", { exact: true }).locator("..").getByText("At least 1", { exact: true })).toBeVisible();
		await expect(contents.getByText("Project webhooks", { exact: true }).locator("..").getByText("0", { exact: true })).toBeVisible();
		await expect(contents.getByText("Group hooks", { exact: true }).locator("..").getByText("At least 2", { exact: true })).toBeVisible();
		await expect(contents.getByText("Project CI/CD variables", { exact: true }).locator("..").getByText("6", { exact: true })).toBeVisible();
		await expect(contents.getByText("Approval rules", { exact: true }).locator("..").getByText("At least 3", { exact: true })).toBeVisible();
		await expect(contents.getByText("Enabled push mirrors", { exact: true }).locator("..").getByText("2", { exact: true })).toBeVisible();
		await expect(contents.getByText("Pull mirrors", { exact: true }).locator("..").getByText("At least 1")).toBeVisible();
		await expect(contents.getByText("Package versions to republish", { exact: true }).locator("..").getByText("At least 7", { exact: true })).toBeVisible();
		await expect(contents.getByText("Container repositories", { exact: true }).locator("..").getByText("At least 2")).toBeVisible();
		const toggle = contents.getByRole("button", { name: "View membership scopes" });
		await expect(toggle.locator("../..")).toContainText("5 scopes");
		await toggle.focus();
		await toggle.press("Enter");
		const membership = contents.getByRole("region", { name: "Membership by scope" });
		await expect(membership.getByRole("row")).toHaveCount(3);
		await expect(membership.getByRole("cell", { name: "Unavailable (forbidden)" })).toBeVisible();
		await expect(membership).toContainText("3 further scopes were collected but not listed");
		await membership.screenshot({ path: testInfo.outputPath("gitlab-membership-panel.png") });
		const close = membership.getByRole("button", { name: "Close membership by scope" });
		await close.focus();
		await close.press("Enter");
		await expect(membership).toHaveCount(0);
		await expect(toggle).toBeFocused();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		const storage = page.getByRole("heading", { name: "Source storage" }).locator("..");
		await expect(storage.getByText("Job artifacts", { exact: true }).locator("..").getByText("At least 4.0 KiB", { exact: true })).toBeVisible();
		await expect(storage.getByText("Pipeline artifacts", { exact: true }).locator("..").getByText("0 B", { exact: true })).toBeVisible();
		await expect(storage.getByText("Snippets", { exact: true })).toBeVisible();
		await expect(storage.getByText("Container registry", { exact: true }).locator("..").getByText("not-reported", { exact: true })).toBeVisible();
		const finalTileTops = await storage.locator(".grid > :nth-last-child(-n+2)").evaluateAll(tiles =>
			tiles.map(tile => tile.getBoundingClientRect().top),
		);
		expect(finalTileTops).toHaveLength(2);
		expect(finalTileTops[1]).toBe(finalTileTops[0]);
		await expect(contents.getByText("Branch protection rules", { exact: true }).locator("..").getByText("3", { exact: true })).toBeVisible();
		await expect(contents.getByText("Inherited branch rules", { exact: true }).locator("..").getByText("Unavailable", { exact: true })).toBeVisible();
		await expect(contents.getByText("Tag protection rules", { exact: true }).locator("..").getByText("At least 2", { exact: true })).toBeVisible();
		const cutover = page.getByRole("region", { name: "Before cutover" });
		await expect(cutover.getByRole("heading", { name: "At least 5 branch protection rules to recreate" })).toBeVisible();
		await expect(cutover).toContainText("At least 1 projects use pull mirrors");

	});
}

for (const width of [1280, 390]) {
	test(`shows cutover and mapping states at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 844 });
		const cutover = page.getByRole("region", { name: "Before cutover" });
		const hydrated = page.waitForRequest(request => request.url().endsWith("/api/rate-limits"));
		await page.goto("/profile/seed-e2e-cutover-review");
		await hydrated;
		await expect(cutover).toContainText("2 to check · 1 to review");
		await expect(cutover).toContainText("Pull mirrors weren't checked");
		await expect(cutover).toContainText("Approval rules weren't checked");
		await expect(cutover).toContainText("Nothing to do for");
		const contents = page.getByRole("heading", { name: "Repository contents" }).locator("..");
		await expect(contents.getByText("Not checked", { exact: true })).toHaveCount(2);
		await expect(page.getByRole("heading", { name: "2 people and 1 team to map" })).toBeVisible();
		await expect(page.getByRole("link", { name: "Map people" })).toHaveAttribute("href", "/mannequins?target=enterprise&org=bitbucket-migration-test");
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
		await page.screenshot({ path: testInfo.outputPath("gitlab-cutover-review.png"), fullPage: true });
		await contents.getByRole("button", { name: "View membership scopes" }).click();
		await expect(contents.getByRole("region", { name: "Membership by scope" })).toBeVisible();
		await page.screenshot({ path: testInfo.outputPath("gitlab-cutover-membership-open.png"), fullPage: true });

		await page.goto("/profile/seed-e2e-cutover-clear");
		await expect(cutover).toContainText("Nothing to check.");
		await expect(contents.getByText("0 scopes", { exact: true })).toBeVisible();
		await expect(contents.getByRole("button", { name: "View membership scopes" })).toHaveCount(0);
		const people = page.getByRole("region", { name: "Everyone is mapped" });
		await expect(people.getByRole("link", { name: "View mappings" })).toHaveAttribute("href", "/mannequins?target=enterprise&org=bitbucket-migration-test");
		await expect(people.getByRole("link", { name: "Start a migration" })).toHaveAttribute("href", "/migrate");
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
		await page.screenshot({ path: testInfo.outputPath("gitlab-cutover-all-clear.png"), fullPage: true });
	});
}

for (const width of [1280, 390]) {
	test(`distinguishes unavailable organization resources from zero at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 844 });
		await page.goto("/profile/seed-e2e-profile");
		const readiness = page.getByRole("region", { name: "Migration readiness" });
		await expect(readiness.getByText("Rulesets", { exact: true }).locator("..").getByText("Unavailable", { exact: true })).toBeVisible();
		await expect(readiness.getByText("Teams", { exact: true }).locator("..").getByText("0", { exact: true })).toBeVisible();
		await readiness.screenshot({ path: testInfo.outputPath("readiness.png") });
	});
}

for (const width of [1280, 390]) {
	test(`shows readiness gaps and planning eligibility at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 844 });
		const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
		await page.goto("/profile/seed-e2e-incomplete-readiness");
		await hydrated;

		const readiness = page.getByRole("region", { name: "Migration readiness" });
		await expect(readiness.getByText("Ready repositories", { exact: true }).locator("..")).toHaveText("1 Ready repositories");
		await expect(readiness.getByText("Repos with incomplete scans").locator("..")).toHaveText("3 Repos with incomplete scans");
		await readiness.screenshot({ path: testInfo.outputPath("readiness-gaps-rollup.png") });

		const table = page.getByRole("table");
		const clean = table.getByRole("row").filter({ hasText: "clean-repository" });
		await expect(clean.getByText("Ready", { exact: true })).toBeVisible();

		const longName = "repository-with-a-long-name-and-incomplete-readiness-evidence";
		const partial = table.getByRole("row").filter({ hasText: longName });
		await expect(partial.getByText("Incomplete scan", { exact: true })).toBeVisible();
		await expect(partial.getByText("Branch rule scan incomplete")).toBeVisible();
		await expect(partial.getByText("Release asset scan incomplete")).toBeVisible();
		await expect(partial.getByRole("checkbox")).toBeDisabled();

		const blocked = table.getByRole("row").filter({ hasText: "blocked-repository" });
		await expect(blocked.getByText("1 blocker", { exact: true })).toBeVisible();
		await expect(blocked.getByText("Required", { exact: true })).toBeVisible();
		await expect(blocked.getByRole("checkbox")).toBeDisabled();
		await expect(blocked.getByText("Release asset scan incomplete")).toBeVisible();

		const empty = table.getByRole("row").filter({ hasText: "empty-repository" });
		await expect(empty.getByText("Not required")).toBeVisible();
		await expect(empty.getByText("Run a new profile to recheck readiness evidence.")).toBeVisible();
		const selectEmpty = empty.getByRole("checkbox", { name: "Select readiness-fixture/empty-repository" });
		await expect(selectEmpty).toBeChecked();
		await selectEmpty.focus();
		await selectEmpty.press("Space");
		await expect(selectEmpty).not.toBeChecked();
		await selectEmpty.press("Space");
		await expect(selectEmpty).toBeChecked();

		const expand = partial.getByRole("button", { name: longName });
		await expand.focus();
		await expand.press("Enter");
		await expect(expand).toHaveAttribute("aria-expanded", "true");
		await expand.press("Enter");
		await expect(expand).toHaveAttribute("aria-expanded", "false");

		const viewport = table.locator("..");
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
		await viewport.screenshot({ path: testInfo.outputPath("readiness-gaps-repositories.png") });
		if (width === 390) {
			await viewport.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
			await viewport.screenshot({ path: testInfo.outputPath("readiness-gaps-repositories-scrolled.png") });
		}
		await page.getByRole("searchbox", { name: "Filter repositories" }).fill("does-not-exist");
		await expect(page.getByText("No repositories match the current filters.")).toBeVisible();
	});
}

for (const width of [1280, 390]) {
	test(`shows Bitbucket cutover, scoped people, and planning at ${width}px`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width, height: 844 });
		await page.goto("/profile/seed-e2e-bitbucket-profile");
		const cutover = page.getByRole("region", { name: "Before cutover" });
		await expect(cutover).toContainText("2 to check · 3 to review");
		await expect(page.getByText("Pull mirrors", { exact: true })).toHaveCount(0);
		await expect(cutover.getByRole("heading", { name: "1 repository uses Git LFS" })).toBeVisible();
		await expect(cutover.getByRole("heading", { name: "2 forks" })).toBeVisible();
		await expect(cutover.getByRole("heading", { name: "1 archived repository" })).toBeVisible();
		await expect(cutover.getByRole("heading", { name: "1 repository without a default branch" })).toBeVisible();
		await expect(cutover.getByRole("heading", { name: "Unknown sizes" })).toBeVisible();
		await expect(page.getByText("Counts by repository")).toHaveCount(0);
		const people = page.getByRole("region", { name: "1 person and 1 team to map" });
		await expect(people).toContainText("0 of 1 people mapped");
		await expect(people.getByRole("link", { name: "Map people" })).toHaveAttribute("href", "/mannequins?target=enterprise&org=bitbucket-migration-test");
		const plan = page.getByRole("region", { name: "Build migration plan" });
		await expect(plan).toContainText("PLATFORM/legacy-web-with-a-long-repository-name-for-mobile-layout-checks");
		expect(await plan.locator("xpath=preceding-sibling::section[1]").getAttribute("aria-labelledby")).toBe(await people.getAttribute("aria-labelledby"));

		const exportHref = "/api/profile/seed-e2e-bitbucket-profile?view=lfs";
		const cutoverExport = cutover.getByRole("link", { name: "Export list" });
		await expect(cutoverExport).toHaveAttribute("href", exportHref);
		await expect(page.locator(`a[href="${exportHref}"]`)).toHaveCount(1);
		await cutoverExport.focus();
		await page.keyboard.press("Tab");
		await expect(people.getByRole("link", { name: "Map people" })).toBeFocused();
		await page.keyboard.press("Shift+Tab");
		await expect(cutoverExport).toBeFocused();
		const downloaded = page.waitForEvent("download");
		await page.keyboard.press("Enter");
		expect((await downloaded).suggestedFilename()).toMatch(/\.json$/);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
		await page.screenshot({ path: testInfo.outputPath("bitbucket-cutover.png"), fullPage: true });
	});
}


test("keeps the LFS download in Source storage when no cutover row applies", async ({ page }) => {
	await page.goto("/profile/seed-e2e-bitbucket-no-lfs");
	const cutover = page.getByRole("region", { name: "Before cutover" });
	await expect(cutover).toContainText("No Git LFS tracking rules found.");
	await expect(cutover.getByRole("link", { name: "Export list" })).toHaveCount(0);

	const exportHref = "/api/profile/seed-e2e-bitbucket-no-lfs?view=lfs";
	const storage = page.getByRole("heading", { name: "Source storage" }).locator("..");
	const report = storage.getByRole("link", { name: "Export LFS tracking report (JSON)" });
	await expect(report).toHaveAttribute("href", exportHref);
	await expect(page.locator(`a[href="${exportHref}"]`)).toHaveCount(1);
	const downloaded = page.waitForEvent("download");
	await report.press("Enter");
	expect((await downloaded).suggestedFilename()).toMatch(/\.json$/);
});

test("keeps the New profile button inside the header at 390px", async ({ page }, info) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/profile");
	const button = page.getByRole("button", { name: "New profile", exact: true });
	await expect(button).toBeVisible();
	const layout = await button.evaluate((element) => ({
		buttonRight: element.getBoundingClientRect().right,
		headerRight: element.closest("header")!.getBoundingClientRect().right,
		pageWidth: document.documentElement.scrollWidth,
	}));
	expect(layout.buttonRight).toBeLessThanOrEqual(layout.headerRight);
	expect(layout.pageWidth).toBe(390);
	await page.screenshot({ path: info.outputPath("profile-header-390.png") });
});

test("admin catalog shows profiles started after bulk queueing without a reload", async ({ page }, info) => {
	const org = `LIVE-${crypto.randomUUID()}`;
	const profileLink = page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /^Profile / });
	const id = `profile-${org}`;
	const db = new Database(".e2e-data/gh-migrate.db");
	try {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.clock.install();
		await page.route("**/api/profile/queue", (route) =>
			route.fulfill({ status: 202, json: { added: 1, discovered: 1 } }),
		);
		await page.route("**/api/profile/queue?**", (route) =>
			route.fulfill({ json: { pending: 0, failed: 0 } }),
		);
		const loaded = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
		await page.goto(`/profile?q=${org}`);
		await loaded;
		const badgeBefore = Number((await profileLink.innerText()).match(/\d+$/)?.[0]);
		await page.getByRole("button", { name: "New profile" }).click();
		await page.getByRole("dialog").getByRole("radio", { name: /Bitbucket Data Center/ }).check();
		await page.getByRole("button", { name: "Start profile" }).click();
		await expect(page.getByRole("main").getByRole("status")).toContainText("1 profile queued.");
		const item = page.getByText(org, { exact: true });
		await expect(item).toHaveCount(0);

		db.run(
			`INSERT INTO profile_runs (id, source_provider, source_api_url, org, state, started_at)
			VALUES (?, 'bitbucket-server', 'https://bitbucket.invalid/rest/api/1.0', ?, 'running', ?)`,
			[id, org, new Date().toISOString()],
		);
		await page.clock.runFor(5100);
		await expect(item).toBeVisible();
		await expect(profileLink).toHaveAccessibleName(`Profile ${badgeBefore + 1}`);
		const row = page.locator("details").filter({ has: item });
		await expect(row).toContainText("Running");
		const spinner = row.locator('svg[class~="motion-safe:animate-spin"]');
		await expect(spinner).toHaveCSS("animation-name", "spin");
		await page.emulateMedia({ reducedMotion: "reduce" });
		await expect(spinner).toHaveCSS("animation-name", "none");
		await page.emulateMedia({ reducedMotion: "no-preference" });
		await row.locator("summary").press("Enter");

		db.run("UPDATE profile_runs SET state='completed', completed_at=? WHERE id=?", [
			new Date().toISOString(), id,
		]);
		await page.clock.runFor(5100);
		await expect(row).toContainText("Completed");
		await expect(spinner).toHaveCount(0);
		await expect(row.getByRole("link", { name: /View full profile/ })).toBeVisible();
		await expect(page.getByRole("searchbox", { name: "Search profiles by project or source" })).toHaveValue(org);
		const newProfile = page.getByRole("button", { name: "New profile" });
		const { buttonRight, headerRight } = await newProfile.evaluate((button) => ({
			buttonRight: button.getBoundingClientRect().right,
			headerRight: button.closest("header")!.getBoundingClientRect().right,
		}));
		expect(buttonRight).toBeLessThanOrEqual(headerRight);
		await page.screenshot({ path: info.outputPath("admin-profile-refresh-390.png") });
		const layout = await page.evaluate(() => ({
			overflow: document.documentElement.scrollWidth - innerWidth,
			offenders: [...document.querySelectorAll("main *")]
				.filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
				.map((el) => `${el.tagName}.${String(el.className)}`).slice(0, 8),
		}));
		expect(layout.overflow, layout.offenders.join(", ")).toBe(0);
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.screenshot({ path: info.outputPath("admin-profile-refresh-1440.png") });

		await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /^Migrations/ }).click();
		await expect(page).toHaveURL(/\/migrate$/);
		const countRequest = page.waitForResponse((response) => response.url().endsWith("/api/profile/count") && response.ok());
		db.run("DELETE FROM profile_runs WHERE id=?", [id]);
		await page.clock.runFor(15_100);
		await countRequest;
		await expect(profileLink).toHaveAccessibleName(`Profile ${badgeBefore}`);
	} finally {
		db.run("DELETE FROM profile_runs WHERE id=?", [id]);
		db.close();
	}
});
