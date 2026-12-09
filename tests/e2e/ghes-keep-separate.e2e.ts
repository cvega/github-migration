import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";

// Mappings decisions for names that already exist on GHES: a user is mapped to an
// existing login or kept separate as a new suspended user, and nobody starts with a
// decision chosen. Teams can merge into an existing team or import with exported access.
const MAPPINGS = "/mannequins?target=enterprise&org=bitbucket-migration-test";
// The second test saves decisions the first one shows as pending; the third
// exports what the second saved and imports decisions for the rest.
test.describe.configure({ mode: "serial" });

async function open(page: Page, pending = "admin") {
	await page.goto(MAPPINGS);
	await expect(page.getByRole("button", { name: `Decide ${pending} in ghes.example` })).toBeEnabled();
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
		// Each saved or pending user names the configured source on its second line.
		await expect(page.getByText("Needs a decision")).toHaveCount(3);
		await expect(page.getByText("Bitbucket Data Center · bitbucket.invalid", { exact: true })).toHaveCount(4);
		await expect(page.getByText("Reserved login on GitHub", { exact: true })).toBeVisible();
		await expect(page.getByText("@alee-bitbucket", { exact: true })).toBeVisible();
		await expect(page.getByText("Kept separate as a new suspended user", { exact: true })).toBeVisible();
		await expect(page.getByText(/rename/i)).toHaveCount(0);
		expect(await noHorizontalScroll(page)).toBe(true);
		await shot("users-pending");

		await page.getByRole("button", { name: "Decide jsmith in ghes.example" }).click();
		await expect(page.getByRole("heading", { name: "Decide jsmith" })).toBeVisible();
		await expect(page.getByText("In ghes.example. User decisions apply to this GHES instance.", { exact: true })).toBeVisible();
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

		await page.getByRole("button", { name: "Decide admin in ghes.example" }).click();
		await expect(
			page.getByText("admin is reserved on GitHub, so it can only be mapped or kept separate.", { exact: true }),
		).toBeVisible();
		await page.getByRole("button", { name: "Cancel" }).click();

		await page.getByRole("button", { name: /^Teams/ }).click();
		await page.getByRole("button", { name: "Decide project_admin_access in ghes.example/bitbucket-migration-test" }).click();
		await expect(
			page.getByText("In ghes.example/bitbucket-migration-test. Team decisions apply to bitbucket-migration-test.", { exact: true }),
		).toBeVisible();
		const merge = page.getByRole("radio", {name:"Merge into an existing team"});
		const create = page.getByRole("radio", {name:"Create on GHES as bitbucket-migration-test/project_admin_access"});
		await expect(merge).toBeFocused();
		await expect(create).not.toBeChecked();
		await page.keyboard.press("ArrowRight");
		await expect(create).toBeChecked();
		expect(await noHorizontalScroll(page)).toBe(true);
		await shot("team-create");
		await page.keyboard.press("ArrowLeft");
		const slug = page.getByLabel("Existing team slug");
		await expect(merge).toBeChecked();
		await expect(slug).toHaveValue("");
		await expect(
			page.getByText("Members of this team get access to the imported repositories.", { exact: true }),
		).toBeVisible();
		expect(await noHorizontalScroll(page)).toBe(true);
		await shot("team-merge");
		await page.getByRole("button", { name: "Cancel" }).click();
	}
  await page.route("**/mannequins/lookup?*side=to*", route => route.fulfill({ json: { name: "Release Engineers", detail: "Exists in bitbucket-migration-test · 4 members" } }));
  await page.getByRole("button",{name:"Add team mapping"}).click();
  await expect(page.getByRole("option",{name:"Bitbucket Data Center · bitbucket.invalid"})).toHaveCount(1);
  await page.getByLabel("Group",{exact:true}).fill("Release Engineers");
  await page.getByRole("radio",{name:"Merge into an existing team"}).focus(); await page.keyboard.press("Space");
  await page.getByLabel("Existing team", {exact:true}).fill("release-engineers");
  await page.getByRole("button",{name:"Save mapping",exact:true}).click();
  await expect(page.getByText("Release Engineers",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Remove mapping for Release Engineers"}).click();
  await expect(page.getByText("Release Engineers",{exact:true})).toHaveCount(0);
	expect(browserErrors).toEqual([]);
});

test("saves keep-separate and merge decisions from the keyboard and refuses a reserved login", async ({ page }, info) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(page);

	// A reserved login is refused as the new login; the suggestion is not.
	await page.getByRole("button", { name: "Decide admin in ghes.example" }).click();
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
	const decide = page.getByRole("button", { name: "Decide jsmith in ghes.example" });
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
	await expect(page.getByRole("status")).toHaveText("Saved mapping for jsmith.");
	await expect(page.getByText("@jsmith-bitbucket", { exact: true })).toBeVisible();
	await expect(page.getByText("Kept separate as a new suspended user")).toHaveCount(2);

	await page.getByRole("button", { name: /^Teams/ }).click();
	const decideTeam = page.getByRole("button", { name: "Decide release_managers in ghes.example/bitbucket-migration-test" });
	await decideTeam.focus();
	await page.keyboard.press("Enter");
	await page.keyboard.press("Space");
	await page.keyboard.press("Tab");
	await expect(page.getByLabel("Existing team slug")).toBeFocused();
	await page.keyboard.type("release-managers");
	await page.keyboard.press("Enter");
	await expect(page.getByRole("status")).toHaveText("Saved mapping for release_managers.");
	const mergedTeam = page.getByText("release-managers", { exact: true });
	await expect(mergedTeam).toBeVisible();
	await expect(mergedTeam.locator("..")).toContainText("Merged into the existing team");
	expect(await noHorizontalScroll(page)).toBe(true);
	await page.screenshot({ path: info.outputPath("ghes-decided-390x844.png"), fullPage: true });

	// Editing keeps the saved slug, and a team still offers no separate choice.
	await page.getByRole("button", { name: "Edit mapping for release_managers" }).click();
	await expect(page.getByRole("radio",{name:"Merge into an existing team"})).toBeChecked();
	await expect(page.getByLabel("Existing team slug")).toBeFocused();
	await expect(page.getByLabel("Existing team slug")).toHaveValue("release-managers");
});

test("exports user decisions with exact keys and imports filled-in rows back", async ({ page }, info) => {
	const shot = (name: string, width: number, height: number) =>
		page.screenshot({ path: info.outputPath(`ghes-csv-${name}-${width}x${height}.png`), fullPage: true });
	for (const [width, height] of [
		[1280, 800],
		[1024, 768],
		[390, 844],
	] as const) {
		await page.setViewportSize({ width, height });
		await open(page);
		await page.getByRole("button", { name: "Export CSV" }).click();
		await expect(page.getByRole("heading", { name: "Export user mappings" })).toBeVisible();
		await page.getByLabel("Source identity type").selectOption({ label: "Bitbucket Data Center · bitbucket.invalid" });
		await expect(
			page.getByText("User decisions apply to this GHES instance, so every organization exports the same users.", { exact: false }),
		).toBeVisible();
		expect(await noHorizontalScroll(page)).toBe(true);
		await shot("export", width, height);
		await page.getByRole("button", { name: "Cancel" }).click();
	}

	await page.getByRole("button", { name: "Export CSV" }).click();
	await page.getByLabel("Source identity type").selectOption({ label: "Bitbucket Data Center · bitbucket.invalid" });
	const [download] = await Promise.all([
		page.waitForEvent("download"),
		page.getByRole("button", { name: "Download CSV" }).click(),
	]);
	expect(download.suggestedFilename()).toBe("mappings-ghes.example-bitbucket-migration-test-bitbucket-server.csv");
	const csv = await readFile(await download.path(), "utf8");
	const automation = `Bitbucket Data Center · bitbucket.invalid,release-${"automation-".repeat(8)}bot`;
	// Recognized Bitbucket user URLs are written exactly; pending rows wait with an empty target.
	expect(csv).toBe(
		[
			"source,source_username,ghes_username,decision",
			"Bitbucket Data Center · bitbucket.invalid,admin,,",
			"Bitbucket Data Center · bitbucket.invalid,alee,alee-bitbucket,keep_separate",
			"Bitbucket Data Center · bitbucket.invalid,jsmith,jsmith-bitbucket,keep_separate",
			`${automation},,`,
			"",
		].join("\n"),
	);
	await expect(page).toHaveURL(/\/mannequins\?target=enterprise&org=bitbucket-migration-test$/);
	await page.getByRole("button", { name: "Cancel" }).click();

	// Fill one pending row in the exported file and import it unchanged otherwise.
	const filled = csv.replace("admin,,", "admin,admin-bitbucket,keep_separate");
	await page.setViewportSize({ width: 390, height: 844 });
	await page.getByRole("button", { name: "Import CSV" }).click();
	await page.getByLabel("Source identity type").selectOption({ label: "Bitbucket Data Center · bitbucket.invalid" });
	await expect(page.getByText("source,source_username,ghes_username,decision", { exact: true })).toBeVisible();
	await page.getByLabel("CSV file").setInputFiles({ name: "users.csv", mimeType: "text/csv", buffer: Buffer.from(filled) });
	await page.getByRole("button", { name: "Import mappings" }).click();
	await expect(page.getByRole("status")).toHaveText("Saved 3 mappings. 1 left undecided.");
	await expect(page.getByText("@admin-bitbucket", { exact: true })).toBeVisible();
	await expect(page.getByText("Needs a decision")).toHaveCount(1);
	expect(await noHorizontalScroll(page)).toBe(true);
	await shot("imported", 390, 844);
	for (const [width, height] of [
		[1280, 800],
		[1024, 768],
	] as const) {
		await page.setViewportSize({ width, height });
		await shot("imported", width, height);
	}
});
