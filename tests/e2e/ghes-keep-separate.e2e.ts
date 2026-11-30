import { expect, type Page, test } from "@playwright/test";

// Mappings decisions for names that already exist on GHES: a user is mapped to an
// existing login or kept separate as a new suspended user, and nobody starts with a
// decision chosen. A team can only be merged into an existing team the administrator
// names: ghe-migrator documents no action that creates a conflicting team separately.
const MAPPINGS = "/mannequins?target=enterprise&org=bitbucket-migration-test";
// The second test saves decisions the first one shows as pending.
test.describe.configure({ mode: "serial" });

async function open(page: Page) {
	await page.goto(MAPPINGS);
	await expect(page.getByRole("button", { name: "Decide jsmith in bitbucket-migration-test" })).toBeEnabled();
}

function noHorizontalScroll(page: Page) {
	return page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
}

test("offers map or keep separate for GHES users and merge for teams at every size", async ({ page }, info) => {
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
		await open(page);
		const shot = (name: string) =>
			page.screenshot({ path: info.outputPath(`ghes-${name}-${width}x${height}.png`), fullPage: true });

		// Pending and decided users, with the reserved login and the separate decision explained.
		await expect(page.getByText("Needs a decision")).toHaveCount(3);
		await expect(page.getByText("Reserved login on GitHub", { exact: true })).toBeVisible();
		await expect(page.getByText("@alee-bitbucket", { exact: true })).toBeVisible();
		await expect(page.getByText("Kept separate as a new suspended user", { exact: true })).toBeVisible();
		await expect(page.getByText(/rename/i)).toHaveCount(0);
		expect(await noHorizontalScroll(page)).toBe(true);
		await shot("users-pending");

		await page.getByRole("button", { name: "Decide jsmith in bitbucket-migration-test" }).click();
		await expect(page.getByRole("heading", { name: "Decide jsmith" })).toBeVisible();
		const mapTo = page.getByRole("radio", { name: "Map to" });
		const keep = page.getByRole("radio", { name: "Keep separate" });
		await expect(mapTo).not.toBeChecked();
		await expect(keep).not.toBeChecked();
		await expect(mapTo).toBeFocused();
		await expect(page.getByRole("textbox", { name: /login|username/ })).toHaveCount(0);
		await shot("user-undecided");
		await keep.check({ force: true });
		await expect(page.getByLabel("New login")).toHaveValue("jsmith-bitbucket");
		await expect(page.getByText("Imported as a new suspended user.", { exact: true })).toBeVisible();
		await shot("user-keep-separate");
		await mapTo.check({ force: true });
		await expect(page.getByLabel("Existing GHES username")).toHaveValue("");
		await expect(page.getByText("Their history is attributed to this account.", { exact: true })).toBeVisible();
		await page.getByRole("button", { name: "Cancel" }).click();

		await page.getByRole("button", { name: "Decide admin in bitbucket-migration-test" }).click();
		await expect(
			page.getByText("admin is reserved on GitHub, so it can only be mapped or kept separate.", { exact: true }),
		).toBeVisible();
		await page.getByRole("button", { name: "Cancel" }).click();

		await page.getByRole("button", { name: /^Teams/ }).click();
		await page.getByRole("button", { name: "Decide PROF01 / project_admin_access in bitbucket-migration-test" }).click();
		// No choice to make: the slug of an existing team, with the access consequence.
		await expect(page.getByRole("radio")).toHaveCount(0);
		await expect(page.getByText(/create separately/i)).toHaveCount(0);
		const slug = page.getByLabel("Existing team slug");
		await expect(slug).toBeFocused();
		await expect(slug).toHaveValue("");
		await expect(
			page.getByText("Members of this team get access to the imported repositories.", { exact: true }),
		).toBeVisible();
		await expect(page.getByText("GHES can only merge this group into an existing team.", { exact: true })).toBeVisible();
		expect(await noHorizontalScroll(page)).toBe(true);
		await shot("team-merge");
		await page.getByRole("button", { name: "Cancel" }).click();
	}
	expect(browserErrors).toEqual([]);
});

test("saves keep-separate and merge decisions from the keyboard and refuses a reserved login", async ({ page }, info) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page);

	// A reserved login is refused as the new login; the suggestion is not.
	await page.getByRole("button", { name: "Decide admin in bitbucket-migration-test" }).click();
	await page.getByRole("radio", { name: "Keep separate" }).check({ force: true });
	const login = page.getByLabel("New login");
	await expect(login).toHaveValue("admin-bitbucket");
	await login.fill("root");
	await page.getByRole("button", { name: "Save decision" }).click();
	await expect(page.getByRole("status")).toHaveText("root is reserved on GitHub. Choose another login to keep separate.");
	// The refusal keeps the selected destination, whose pending rows stay listed.
	await expect(page).toHaveURL(/target=enterprise&org=bitbucket-migration-test/);
	await page.screenshot({ path: info.outputPath("ghes-reserved-refused-390x844.png"), fullPage: true });
	await page.getByRole("button", { name: "Cancel" }).click();

	// Keyboard: open, choose with arrows, move to the login, save.
	const decide = page.getByRole("button", { name: "Decide jsmith in bitbucket-migration-test" });
	await decide.focus();
	await page.keyboard.press("Enter");
	await expect(page.getByRole("radio", { name: "Map to" })).toBeFocused();
	await page.keyboard.press("ArrowRight");
	const keep = page.getByRole("radio", { name: "Keep separate" });
	await expect(keep).toBeChecked();
	await expect(keep).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(page.getByLabel("New login")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByRole("status")).toHaveText("Saved 1 mapping(s).");
	await expect(page.getByText("@jsmith-bitbucket", { exact: true })).toBeVisible();
	await expect(page.getByText("Kept separate as a new suspended user")).toHaveCount(2);

	await page.getByRole("button", { name: /^Teams/ }).click();
	const decideTeam = page.getByRole("button", { name: "Decide PROF01 / release_managers in bitbucket-migration-test" });
	await decideTeam.focus();
	await page.keyboard.press("Enter");
	await expect(page.getByLabel("Existing team slug")).toBeFocused();
	await page.keyboard.type("release-managers");
	await page.keyboard.press("Enter");
	await expect(page.getByRole("status")).toHaveText("Saved 1 mapping(s).");
	await expect(page.getByText("release-managers", { exact: true })).toBeVisible();
	await expect(page.getByText("Merged into the existing team", { exact: true })).toBeVisible();
	expect(await noHorizontalScroll(page)).toBe(true);
	await page.screenshot({ path: info.outputPath("ghes-decided-390x844.png"), fullPage: true });

	// Editing keeps the saved slug, and a team still offers no separate choice.
	await page.getByRole("button", { name: "Edit mapping for PROF01 / release_managers" }).click();
	await expect(page.getByRole("radio")).toHaveCount(0);
	await expect(page.getByLabel("Existing team slug")).toBeFocused();
	await expect(page.getByLabel("Existing team slug")).toHaveValue("release-managers");
});
