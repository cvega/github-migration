import { expect, test } from "@playwright/test";

test("saves an organization member reclaim and imports mappings", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/mannequins?target=ghec");
  await expect(page.getByRole("heading", { name: "Mappings", exact: true })).toBeVisible();
  await expect(page.getByRole("combobox")).toHaveCount(1);
  await expect(page.getByRole("combobox", { name: "Source", exact: true })).toHaveValue("");
  await page.getByRole("button", { name: "Add user mapping" }).click();
  await page.route("**/mannequins/lookup?**", route => {
    const params = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: params.get("side") === "from"
      ? { name: "Alice", detail: "Found in profile · active in 9 repositories" }
      : params.get("name") === "target-alice" ? { name: "Alice", detail: "Member of test-target-org" } : null });
  });
  await expect(page.getByText("Reclaim a mannequin as an organization member after import.")).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.getByLabel("Username", { exact: true })).toBeFocused();
  await page.getByLabel("Username", { exact: true }).fill("identity-e2e-alice");
  await page.getByLabel("Organization member").fill("absent");
  await expect(page.getByText("No active member named absent in test-target-org")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save mapping" })).toBeDisabled();
  await page.getByLabel("Organization member").fill("target-alice");
  await expect(page.getByText("Alice · Member of test-target-org", {exact:true})).toBeVisible();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath(`reclaim-${width}.png`),fullPage:true});
  }
  await page.getByRole("button", { name: "Save mapping" }).click();
  await expect(page.getByText("identity-e2e-alice", { exact: true })).toBeVisible();
  const send = page.getByRole("button", {name:"Send invitations (0 ready)"});
  await expect(send).toBeDisabled();
  await expect(page.getByRole("button",{name:"Refresh",exact:true})).toBeDisabled();
  await expect(page.getByText("Claimed their history", { exact:true })).toBeVisible();
  await expect(page.getByText(/^As of .* UTC$/)).toBeVisible();
  await expect(page.getByText("Status unavailable right now", {exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Check mappings"})).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Add user mapping"})).toBeEnabled();
  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:844});
    await page.screenshot({path:test.info().outputPath(`invitations-${width}.png`),fullPage:true});
  }
  await page.getByRole("button", { name: "Import CSV" }).click();
  const origin = page.getByLabel("Source origin");
  await expect(origin).toHaveValue("");
  await origin.focus();
  await origin.press("Home");
  const gitlabIndex = await origin.locator('option[value="https://gitlab.example.com"]').evaluate((option: HTMLOptionElement) => option.index);
  for (let i = 0; i < gitlabIndex; i++) await origin.press("ArrowDown");
  await expect(origin).toHaveValue("https://gitlab.example.com");
  for (const width of [1280, 390]) {
    await page.setViewportSize({width,height:844});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath(`mapping-origin-${width}.png`),fullPage:true});
  }
  await page.getByLabel("CSV file").setInputFiles({
    name: "mappings.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("source_identity,target_username\nidentity-e2e-bob,target-bob\n"),
  });
  await page.getByRole("button", { name: "Import mappings" }).click();
  await expect(page.getByText("identity-e2e-bob", { exact: true })).toBeVisible();
  const source = page.getByRole("combobox", { name: "Source", exact: true });
  const gitlab = source.getByRole("option", { name: /^GitLab Self-Managed · gitlab\.example\.com \(\d+\)$/ });
  await expect(gitlab).toBeAttached();
  await source.focus();
  await source.press("Home");
  const sourceIndex = await gitlab.evaluate((option: HTMLOptionElement) => option.index);
  for (let i = 0; i < sourceIndex; i++) await source.press("ArrowDown");
  await expect(source).toHaveValue("https://gitlab.example.com");
  await expect(page.getByText("identity-e2e-alice", { exact: true })).toHaveCount(0);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath(`imported-gitlab-source-${width}.png`),fullPage:true});
  }
  await source.selectOption("");
  const edit = page.getByRole("button", { name: "Edit mapping for identity-e2e-alice" });
  const remove = page.getByRole("button", { name: "Remove mapping for identity-e2e-alice" });

  // Hold hydration so the server-rendered controls can be tested without a timing race.
  const scripts = Promise.withResolvers<void>();
  await page.route("**/*", async (route) => {
    if (route.request().resourceType() === "script") await scripts.promise;
    await route.continue();
  });
  try {
    await page.reload({ waitUntil: "commit" });
    await expect(edit).toBeVisible();
    await expect(edit).toBeDisabled();
    await expect(page.getByRole("button", { name: "Import CSV" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Add user mapping" })).toBeDisabled();
    await expect(page.getByRole("button", { name: /^Teams/ })).toHaveCount(0);
    await expect(remove).toBeEnabled();
  } finally {
    scripts.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }

  await expect(page.getByText("identity-e2e-alice", { exact: true })).toBeVisible();
  await expect(page.getByText("identity-e2e-bob", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  for (const button of [edit, remove]) {
    await expect(button).toHaveCSS("width", "32px");
    await expect(button).toHaveCSS("height", "32px");
  }
  await edit.click();
  const login = page.getByLabel("Target username", { exact: true });
  await expect(login).toBeFocused();
  await login.fill("discarded-edit");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(edit).toBeFocused();
  await edit.press("Enter");
  await expect(login).toHaveValue("target-alice");
  await login.fill("updated-alice");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("@updated-alice", { exact: true })).toBeVisible();
  await expect(edit).toBeFocused();
  await page.reload();
  await expect(page.getByText("@updated-alice", { exact: true })).toBeVisible();
  await remove.click();
  await expect(edit).toHaveCount(0);
  await expect(page.getByText("identity-e2e-bob", { exact: true })).toBeVisible();
});

test("GHES saved mannequin mappings have no legacy invitation controls", async ({ page }) => {
  await page.goto("/mannequins?target=enterprise");
  await expect(page.getByText("mapped-contributor", { exact: true })).toBeVisible();
  await expect(page.locator("button").filter({ hasText: /Check mappings|Send matched invitations/ })).toHaveCount(0);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`ghes-mappings-${width}.png`), fullPage: true });
  }
});

test("GHES draft coverage and download follow the selected identity type", async ({ page }) => {
  await page.goto("/mannequins?target=enterprise");
  await page.route("**/mannequins/export?**draft=summary", route =>
    route.fulfill({ json: route.request().url().includes("%3Ateam")
      ? { status: "unavailable", count: null, reserved: null }
      : { status: "at-least", count: 12, reserved: 2 } }));
  const openExport = page.getByRole("button", { name: "Export CSV" });
  await expect(openExport).toBeEnabled();
  await openExport.press("Enter");
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByText("At least 12 unmapped · at least 2 reserved logins")).toBeVisible();
    const link = page.getByRole("link", { name: "Download draft CSV" });
    await link.scrollIntoViewIfNeeded();
    await link.focus();
    await expect(link).toBeFocused();
    await expect(link).toHaveAttribute("href", /target=enterprise.*org=bitbucket-migration-test.*draft=csv/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath(`draft-${width}.png`)});
  }
  await page.getByRole("button", {name:"Cancel"}).click();
  await page.getByRole("button",{name:/^Teams/}).click();
  await openExport.press("Enter");
  await expect(page.getByText("Profile identity counts are unavailable.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Download draft CSV" })).toHaveCount(0);
});

test("confirms both sides of the GHES panel and returns keyboard focus", async ({ page }, info) => {
  const host = "bitbucket.engineering-platform-and-release-infrastructure.example";
  await page.route("**/mannequins?target=enterprise", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replaceAll("bitbucket.invalid", host) });
  });
  await page.goto("/mannequins?target=enterprise");
  await page.route("**/mannequins/lookup?**", route => {
    const params = new URL(route.request().url()).searchParams;
    const team = params.get("sourceKind")?.endsWith(":team");
    const card = params.get("side") === "from"
      ? { name: team ? "project_admin_access" : "Administrator", detail: team ? "Found in profile · in PROF01 and 2 more projects" : "Found in profile · active in 14 repositories" }
      : { name: team ? "Project Admin Access" : "GHE Admin", detail: team ? "Exists in bitbucket-migration-test · 4 members" : "Exists on GHES · site administrator" };
    return route.fulfill({ json: card });
  });
  for (const team of [false, true]) {
    if (team) await page.getByRole("button", { name: /^Teams/ }).press("Enter");
    const add = page.getByRole("button", { name: team ? "Add team mapping" : "Add user mapping" });
    await expect(add).toBeEnabled();
    await add.press("Enter");
    const input = page.getByLabel(team ? "Group" : "Username", {exact:true});
    await expect(input).toBeFocused();
    if (team) await page.getByRole("radio", {name:"Merge into an existing team"}).check({force:true});
    await input.fill(team ? "project_admin_access" : "root");
    await page.getByLabel(team ? "Existing team" : "Existing GHES username", {exact:true}).fill(team ? "project_admin_access" : "ghe-admin");
    await expect(page.getByRole("button", {name:"Save mapping"})).toBeEnabled();
    await expect(page.getByText(team ? /project_admin_access · in PROF01/ : /Administrator · active in 14/)).toBeVisible();
    for (const width of [1280, 850, 390]) {
      await page.setViewportSize({ width, height: 960 });
      await input.focus();
      const target = page.locator('input[name="targetLogin"]');
      await expect(input).toHaveCSS("height", "36px");
      await expect(target).toHaveCSS("height", "36px");
      const sourceField = page.getByTitle(`Bitbucket Data Center · ${host}`);
      await expect(sourceField).toBeVisible();
      expect(await sourceField.getByText(host, {exact:true}).evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      const control = page.getByRole("group", {name:"Decision"});
      if (team) {
        await expect(control.getByRole("radio")).toHaveCount(2);
        await expect(page.getByRole("radio", {name:"Merge into an existing team"})).toBeVisible();
      } else {
        const options = await control.locator("label").evaluateAll(labels => labels.map(label => label.clientWidth));
        expect(options).toHaveLength(2);
        expect(Math.abs(options[0]! - options[1]!)).toBeLessThanOrEqual(1);
        expect((await control.boundingBox())!.y).toBeLessThan((await input.boundingBox())!.y);
      }
      const [sourceBox, targetBox] = await Promise.all([input.boundingBox(), target.boundingBox()]);
      if (width > 760) {
        expect(sourceBox!.y).toEqual(targetBox!.y);
        expect(sourceBox!.x + sourceBox!.width).toBeLessThan(targetBox!.x);
      } else {
        expect(sourceBox!.y).toBeLessThan(targetBox!.y);
        await expect(page.getByRole("button", {name:"Save mapping"})).toHaveCSS("height", "44px");
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.locator("form").filter({has:input}).screenshot({path:info.outputPath(`panel-${team ? "team" : "user"}-${width}.png`)});
    }
    await page.getByRole("button", {name:"Cancel"}).press("Enter");
    await expect(add).toBeFocused();
  }
});

test("mapping lookup feedback follows the current name and decision", async ({ page }, info) => {
  await page.goto("/mannequins?target=enterprise");
  const pending = Promise.withResolvers<void>();
  await page.route("**/mannequins/lookup?**", async route => {
    const name = new URL(route.request().url()).searchParams.get("name");
    if (name === "slow") await pending.promise;
    if (name === "offline") return route.fulfill({ status: 502 });
    if (name === "invalid!") return route.fulfill({ status: 400 });
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(
      name === "taken" || name === "slow" ? { name: "Taken", detail: "Exists on GHES" } : null
    ) });
  });
  await page.getByRole("button", { name: "Add user mapping" }).click();
  const save = page.getByRole("button", {name:"Save mapping"});
  await page.getByLabel("Username", {exact:true}).fill("unseen");
  await expect(page.getByText("Not in the profile yet. You can still save it.")).toBeVisible();
  const login = page.locator('input[name="targetLogin"]');
  const request = page.waitForRequest(r => r.url().includes("name=slow"));
  await login.fill("slow");
  await request;
  await expect(page.getByText("Checking…")).toBeVisible();
  await expect(save).toBeDisabled();
  await login.fill("absent");
  await expect(page.getByText("No GHES user named absent")).toBeVisible();
  pending.resolve();
  await expect(save).toBeDisabled();
  await page.getByRole("radio", {name:"Map to"}).press("ArrowRight");
  await expect(page.getByLabel("New GHES username")).toHaveValue("absent");
  await expect(page.getByText("Will be imported as a new suspended user", {exact:true})).toBeVisible();
  await expect(save).toBeEnabled();
  await login.fill("taken");
  await expect(page.getByText("taken already exists on GHES")).toBeVisible();
  await expect(save).toBeDisabled();
  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:900});
    const panel = page.locator("form").filter({has:login});
    await panel.screenshot({path:info.outputPath(`feedback-${width}.png`)});
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await login.fill("invalid!");
  await expect(page.getByText("Enter a valid destination name.")).toBeVisible();
  await expect(save).toBeDisabled();
  await login.fill("offline");
  await expect(page.getByText("Couldn’t check GHES right now.")).toBeVisible();
  await expect(save).toBeEnabled();
  await page.getByRole("radio", {name:/Keep.*separate/i}).press("ArrowLeft");
  await expect(page.getByText("Couldn’t check GHES right now.")).toBeVisible();
  await expect(save).toBeEnabled();
  await page.getByRole("button",{name:"Cancel"}).press("Enter");
  await page.getByRole("button",{name:/^Teams/}).click();
  await page.getByRole("button",{name:"Add team mapping"}).click();
  await page.getByLabel("Group", {exact:true}).fill("team");
  await page.getByLabel("Existing team",{exact:true}).fill("absent");
  await expect(page.getByText("No GHES team named absent")).toBeVisible();
  await expect(save).toBeDisabled();
  await page.getByRole("radio", {name: "Merge into an existing team"}).press("ArrowRight");
  await page.getByLabel("Group", {exact:true}).fill("QA & Release");
  await expect(page.getByLabel("New team", {exact:true})).toHaveValue("qa-release");
  await expect(save).toBeEnabled();
  await expect(page.getByText("Members of this team get access to the imported repositories.")).toHaveCount(0);
  const teamPanel = page.locator("form").filter({has:save});
  for (const [width, height] of [[1280, 800], [390, 844]] as const) {
    await page.setViewportSize({width, height});
    await teamPanel.screenshot({path:info.outputPath(`create-team-panel-${width}.png`)});
    expect(await teamPanel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});

test("filters both mapping tabs by stored source origin", async ({ page }, info) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/mannequins?target=enterprise&org=bitbucket-migration-test");
    const source = page.getByRole("combobox", { name: "Source", exact: true });
    await expect(source).toBeEnabled();
    const bitbucket = source.getByRole("option", { name: /^Bitbucket Data Center · bitbucket\.invalid/ });
    await expect(bitbucket).toBeAttached();
    await expect(page.getByText("mapped-contributor", { exact: true })).toBeVisible();
    await source.focus();
    await source.press("Home");
    const index = await bitbucket.evaluate((option: HTMLOptionElement) => option.index);
    for (let i = 0; i < index; i++) await source.press("ArrowDown");
    await expect(source).toHaveValue("https://bitbucket.invalid");
    await expect(page.getByText("jsmith", { exact: true })).toBeVisible();
    await expect(page.getByText("mapped-contributor", { exact: true })).toHaveCount(0);
    const userCount = await bitbucket.textContent();
    await page.screenshot({ path: info.outputPath(`mappings-source-users-${width}.png`) });

    await page.getByRole("button", { name: /^Teams/ }).press("Enter");
    await expect(source).toHaveValue("https://bitbucket.invalid");
    await expect(bitbucket).not.toHaveText(userCount ?? "");
    await expect(source.getByRole("option", { name: /^All sources \(/ })).toBeAttached();
    await expect(page.getByText("project_admin_access", { exact: true })).toBeVisible();
    await expect(page.getByText("jsmith", { exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`mappings-source-teams-${width}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});
