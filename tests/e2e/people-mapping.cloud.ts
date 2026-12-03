import { expect, test } from "@playwright/test";

test("searches profiled Cloud people without a configured workspace and saves a previously unseen account ID", async ({ page }, info) => {
  const accountId = "557058:c0b72ad0-1cb5-4018-9cdc-0cde8492c443";
  await page.route("**/mannequins/lookup?**", async route => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("side") === "to")
      return route.fulfill({ json: { name: "Maria Lopez", detail: "Exists on GHES" } });
    if (query.get("name") === "unavailable") return route.fulfill({ status: 502 });
    if (query.get("name") !== "maria") return route.continue();
    return route.fulfill({ json: [
      {name:"Maria Lopez", detail:"maria-l · enterprise-migration-platform-engineering · seen in 12 repositories", identity:"5b10ac8d82e05b22cc7d4ef5"},
      {name:"Maria Chen", detail:"mchen · acme · seen in 3 repositories", identity:"5b10ac8d82e05b22cc7d4ef6"},
    ] });
  });
  await page.goto("/mannequins?target=enterprise");
  await page.getByRole("button", {name:"Add user mapping"}).click();
  await page.getByLabel("Configured source").selectOption({ label: "Bitbucket Cloud · api.bitbucket.org" });
  const input = page.getByLabel("Person", {exact:true});
  await input.fill("maria");
  await page.getByLabel("Existing GHES username", {exact:true}).fill("mlopez");
  const save = page.getByRole("button", {name:"Save mapping"});
  await expect(save).toBeDisabled();
  await page.getByRole("button", {name:/Maria Lopez/}).press("Enter");
  await expect(save).toBeEnabled();
  for (const width of [1280, 390]) {
    await page.setViewportSize({width, height:960});
    await input.focus();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator("form").filter({has:input}).screenshot({path:info.outputPath(`cloud-${width}.png`)});
  }
  await input.fill("unavailable");
  await expect(page.getByText("Could not check this name.", { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  await input.fill("712020:maria");
  await expect(save).toBeDisabled();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(id => navigator.clipboard.writeText(id), accountId);
  await input.press("Control+a");
  await input.press("Control+v");
  await expect(page.getByRole("status").filter({hasText:"Account ID, not in the profile. You can still save it."})).toBeVisible();
  await save.click();
  await expect(page.getByText(accountId, {exact:true})).toBeVisible();
});

test("selects each configured GitHub reclaim connection by keyboard", async ({ page }, info) => {
  await page.goto("/mannequins?target=ghec");
  await page.getByRole("button", {name:"Add user mapping"}).click();
  const picker = page.getByLabel("Configured source");
  const panel = page.locator("form").filter({has: picker});
  await picker.focus();
  await picker.press("Home");
  for (const [edition, origin, width] of [
    ["GitHub Enterprise Server", "https://ghes.example", 1280],
    ["GitHub.com", "https://api.github.com", 390],
  ] as const) {
    await page.setViewportSize({width, height: 900});
    if (width === 390) await picker.press("ArrowDown");
    await expect(panel.locator('[name="reclaimSource"]')).toHaveValue(`${edition} · ${new URL(origin).host}`);
    await expect(panel.locator('[name="sourceOrigin"]')).toHaveValue(origin);
    await panel.screenshot({path:info.outputPath(`github-reclaim-${width}.png`)});
  }
});

test("selects both GitLab connections for GHES user mappings", async ({page}, info) => {
  await page.goto("/mannequins?target=enterprise");
  await page.getByRole("button", {name:"Add user mapping"}).click();
  const picker = page.getByLabel("Configured source");
  const panel = page.locator("form").filter({has:picker});
  await picker.focus();
  await picker.press("End");
  for (const [host, width] of [["gitlab.com",1280],["gitlab.example.com",390]] as const) {
    await page.setViewportSize({width,height:900});
    if (width === 390) await picker.press("ArrowUp");
    await expect(panel.locator('[name="sourceOrigin"]')).toHaveValue("https://" + host);
    await expect(panel.locator('[name="sourceKind"]')).toHaveValue("ghe-migrator:gitlab");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await panel.screenshot({path:info.outputPath(`ghes-gitlab-${width}.png`)});
  }
});
