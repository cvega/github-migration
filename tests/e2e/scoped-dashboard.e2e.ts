import { seedOperators } from "./fixtures/seed-operators";
import { Database } from "bun:sqlite";
import { expect, type Locator, test } from "@playwright/test";

// The scenarios seed the same disposable SQLite database.
test.describe.configure({ mode: "default" });

async function chooseSource(access: Locator, namespace: string) {
  const choices = access.getByRole("navigation", { name: "Choose a source" });
  if (!(await choices.isVisible())) await access.getByLabel(/^Choose a source:/).press("Enter");
  await choices.getByRole("link", { name: `${namespace} · Bitbucket Data Center · bitbucket.invalid` }).click();
  await expect(access.getByRole("group", { name: `GitHub destinations for ${namespace}` })).toBeVisible();
}

test("admin and operator use the same report and migration pages, with disjoint scope enforced", async ({ browser, page: admin }, info) => {
  const {suffix,password} = seedOperators();
  const report = `/profile/portal-a-${suffix}`;
  await admin.goto(report);
  const heading = await admin.getByRole("heading", { level: 1 }).innerText();
  await admin.screenshot({ path: info.outputPath("admin-profile.png") });
  for (const tag of ["a", "b"]) {
    const context = await browser.newContext({ storageState: undefined });
    try {
      const page = await context.newPage();
      const own = `portal-${tag}-${suffix}`;
      const other = `portal-${tag === "a" ? "b" : "a"}-${suffix}`;
      const ownProject = `PORTAL${tag.toUpperCase()}${suffix}`;
      await page.goto("/login", { waitUntil: "networkidle" });
      await page.getByLabel("Username").fill(own);
      await page.getByLabel("Password").fill(password);
      await page.getByRole("button", { name: "Sign in" }).click();
      await expect(page.getByRole("heading", { name: "Profile, map, and migrate" })).toBeVisible();
      const map = page.getByRole("region", { name: "Map people" });
      await expect(map.getByText("Mapping counts unavailable")).toBeVisible();
      await expect(map.getByText("Done", { exact: true })).toHaveCount(0);
      await expect(page.getByText("Mapping readiness is unknown.")).toBeVisible();
      await expect(page.getByText("Everyone profiled is mapped.")).toHaveCount(0);
      await expect(map.getByRole("link")).toHaveCount(0);
      expect((await context.request.get("/mannequins/export?draft=stored-csv")).status()).toBe(404);
      const nav = page.getByRole("navigation", { name: "Primary" });
      await nav.getByRole("link", { name: /^Profile/ }).click();
      await expect(page.getByRole("heading", { name: "Source profiles" })).toBeVisible();
      await expect(page.locator("main")).toContainText(ownProject);
      expect((await page.goto(`/profile/${own}`))?.status()).toBe(200);
      await expect(page.locator("main")).toContainText(`private-${tag}`);
      const plan = page.getByRole("region", { name: "Build migration plan" });
      const destination = plan.getByRole("definition");
      await expect(plan.getByText("Assigned destination", { exact: true })).toBeVisible();
      await expect(destination).toContainText("test-target-org");
      await expect(destination).toContainText("GitHub Enterprise Cloud");
      await expect(plan.getByRole("combobox")).toHaveCount(0);
      const launch = plan.getByRole("button", { name: "Launch batch" });
      if (tag === "a") {
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading);
        await page.screenshot({ path: info.outputPath("operator-profile.png") });
        await page.setViewportSize({ width: 390, height: 844 });
        const exportPlan = plan.getByRole("button", { name: "Export" });
        const exportBox = await exportPlan.boundingBox();
        const launchBox = await launch.boundingBox();
        if (!exportBox || !launchBox) throw new Error("Expected both plan actions to be visible");
        expect(await destination.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThan(exportBox.y);
        expect(launchBox.x).toBeGreaterThanOrEqual(exportBox.x + exportBox.width);
        expect(launchBox.y).toBeLessThan(exportBox.y + exportBox.height);
        await expect(launch).toBeDisabled();
        await plan.getByRole("checkbox", { name: `Select ${ownProject}/private-a` }).check();
        await expect(launch).toBeEnabled();
      } else {
        await expect(destination).toContainText("Read only");
        await expect(launch).toHaveCount(0);
      }
      await nav.getByRole("link", { name: /^Migrations/ }).click();
      await expect(page.getByRole("heading", { name: "Migrations", exact: true })).toBeVisible();
      await expect(page.locator("main")).toContainText(`private-${tag}`);
      await expect(page.locator("main")).not.toContainText(`private-${tag === "a" ? "b" : "a"}`);
      await page.getByRole("link", {name:"New migration",exact:true}).click();
      await expect(page.getByRole("heading", {name:"Assigned projects"})).toBeVisible();
      const pick = page.getByLabel(`Select all repositories in ${ownProject}`, {exact:false});
      if (tag === "a") await expect(pick).toBeEnabled();
      else await expect(pick).toBeDisabled();
      await expect(page.locator("main")).not.toContainText(`PORTAL${tag === "a" ? "B" : "A"}${suffix}`);
      expect((await page.goto(`/migrate/${own}`))?.status()).toBe(200);
      for (const path of [`/profile/${other}`, `/migrate/${other}`, `/admin/users`, `/setup`, `/api/migrate/events`])
        expect((await context.request.get(path)).status(), path).toBe(404);
    } finally { await context.close(); }
  }
});

test("admin assigns destination sets per source; an operator switches sources without carrying a route or selection across", async ({browser,page:admin},info) => {
  const {suffix,password} = seedOperators();
  const operator = `portal-a-${suffix}`;
  const a = `PORTALA${suffix}`;
  const b = `PORTALB${suffix}`;
  await admin.goto(`/admin/users?q=${operator}`);
  await admin.getByRole("link",{name:`Manage ${operator}`}).click();
  const access = admin.getByRole("region",{name:"Migration access"});
  await chooseSource(access, a);
  await expect(access.getByRole("link",{name:`View report for ${a}`})).toHaveAttribute("href",`/profile/${operator}`);
  const destinations = access.getByRole("group",{name:`GitHub destinations for ${a}`});
  const assigned = destinations.getByRole("listitem").filter({hasText:"test-target-org"});
  await expect(access.getByText("test-target-org",{exact:true})).toHaveCount(1);
  await expect(assigned.getByRole("checkbox")).toHaveCount(0);
  await expect(assigned.getByRole("button",{name:/^Remove/})).toBeVisible();
  await expect(assigned).toContainText("View and migrate");
  await expect(access.getByRole("button",{name:"Assign destinations"})).toBeDisabled();
  for (const width of [971,1440,390]) {
    await admin.setViewportSize({width,height:844});
    expect(await admin.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    const section = await access.boundingBox();
    const list = await destinations.boundingBox();
    if (!section || !list) throw new Error("Expected destination list");
    expect(list.width).toBeGreaterThan(section.width * 0.85);
    await access.screenshot({path:info.outputPath(`admin-routes-${width}.png`)});
  }
  await access.getByRole("checkbox",{name:"Cloud alternate-org",exact:true}).check();
  await access.getByRole("checkbox",{name:"Cloud archive-org",exact:true}).check();
  await expect(access.getByText("2 selected",{exact:true})).toBeVisible();
  await access.getByRole("button",{name:"Assign destinations"}).click();
  await expect(admin.getByRole("status")).toHaveText("Assigned 2 destinations.");
  // Every cloud destination is assigned; only the e2e server's GHES destination is still offered.
  await expect(destinations.getByRole("checkbox",{name:/^Cloud /})).toHaveCount(0);
  await expect(destinations.getByRole("checkbox",{name:"Server bitbucket-migration-test",exact:true})).toBeVisible();
  await chooseSource(access, b);
  const bDestinations = access.getByRole("group",{name:`GitHub destinations for ${b}`});
  const secondSourceTarget = bDestinations.getByRole("checkbox",{name:"Cloud alternate-org",exact:true});
  await secondSourceTarget.check();
  await expect(secondSourceTarget).toBeChecked();
  await access.getByLabel("Permission for new destinations").selectOption("migrate");
  await access.getByRole("button",{name:"Assign destinations"}).click();
  await expect(admin.getByRole("status")).toHaveText("Assigned 1 destination.");
  await access.screenshot({path:info.outputPath("admin-routes.png")});

  const context = await browser.newContext({storageState:undefined});
  try {
    const page = await context.newPage();
    await page.goto("/login", { waitUntil: "networkidle" });
    await page.getByLabel("Username").fill(operator);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button",{name:"Sign in"}).click();
    await expect(page.getByRole("heading",{name:"Profile, map, and migrate"})).toBeVisible();
    await page.goto(`/profile/${operator}`);
    const plan = page.getByRole("region",{name:"Build migration plan"});
    const target = plan.getByRole("combobox",{name:"Assigned destination"});
    await expect(target).toHaveValue("");
    await expect(target).toBeEnabled();
    const launch = plan.getByRole("button",{name:"Launch batch"});
    await plan.getByRole("checkbox",{name:`Select ${a}/private-a`}).check();
    await expect(plan.getByText("1 selected",{exact:true})).toBeVisible();
    await expect(launch).toBeDisabled();
    await target.selectOption({label:"GHEC · alternate-org · Read only"});
    await expect(launch).toHaveCount(0);
    await target.selectOption({label:"GHEC · test-target-org"});
    await expect(launch).toBeEnabled();
    for (const width of [1440,1093,390]) {
      await page.setViewportSize({width,height:844});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await plan.screenshot({path:info.outputPath(`operator-routes-${width}.png`)});
    }
    const switcher = page.getByText("Switch source",{exact:true});
    await switcher.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("navigation",{name:"Assigned sources"}).getByRole("link",{name:`${b} · Bitbucket Data Center`}).click();
    await expect(page).toHaveURL(new RegExp(`/profile/portal-b-${suffix}$`));
    await expect(plan.getByRole("combobox")).toHaveCount(0);
    await expect(plan.getByRole("definition")).toContainText("alternate-org");
    await expect(plan.getByRole("checkbox",{name:`Select ${b}/private-b`})).not.toBeChecked();
    await expect(plan).not.toContainText("test-target-org");
  } finally {
    await context.close();
  }
});

test("admin can assign and remove routes without JavaScript, even after the operator is disabled", async ({browser,page:admin}) => {
  const {suffix} = seedOperators();
  const username = `portal-a-${suffix}`;
  const b = `PORTALB${suffix}`;
  const context = await browser.newContext({javaScriptEnabled:false,storageState:await admin.context().storageState()});
  try {
    const page = await context.newPage();
    await page.goto(`/admin/users?q=${username}`);
    await page.getByRole("link",{name:`Manage ${username}`}).click();
    const access = page.getByRole("region",{name:"Migration access"});
    await chooseSource(access, b);
    await access.getByRole("button",{name:"Assign destinations"}).click();
    await expect(page.getByRole("alert")).toContainText("Choose a source and one or more distinct destinations");
    await access.getByRole("checkbox",{name:"Cloud alternate-org",exact:true}).check();
    await access.getByRole("button",{name:"Assign destinations"}).click();
    await expect(page.getByRole("status")).toHaveText("Assigned 1 destination.");
    const row = access.getByRole("group",{name:`GitHub destinations for ${b}`}).getByRole("listitem").filter({hasText:"alternate-org"});
    await expect(row).toContainText("View only");
    await row.getByRole("button",{name:/^Remove/}).click();
    await expect(access.getByRole("checkbox",{name:"Cloud alternate-org",exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Disable user"}).click();
    await expect(access).toContainText("Only active operators can receive route assignments");
    await access.getByRole("button",{name:`Remove PORTALA${suffix} (bitbucket-server) to test-target-org (ghec)`}).click();
    await expect(page.getByRole("status")).toHaveText("Profile access removed.");
    await expect(access.getByRole("button",{name:/^Remove/})).toHaveCount(0);
  } finally { await context.close(); }
});

test("user access links to the target cards and native forms enforce credential reach", async ({browser,page:admin}) => {
  const {suffix} = seedOperators();
  const context = await browser.newContext({javaScriptEnabled:false,storageState:await admin.context().storageState()});
  try {
    const page=await context.newPage();
    await page.goto(`/admin/users?q=portal-a-${suffix}`);
    await page.getByRole("link",{name:`Manage portal-a-${suffix}`}).click();
    await page.getByRole("link",{name:"Manage targets"}).click();
    const enterprise = page.getByRole("article",{name:"GitHub Enterprise Server"});
    const org = "organization-with-a-long-setup-login";
    await enterprise.getByLabel("Add an organization").fill(org);
    await enterprise.getByRole("button",{name:"Add",exact:true}).press("Enter");
    await expect(enterprise.getByRole("alert")).toContainText(org);
    await expect(enterprise.getByRole("button",{name:`Remove ${org}`})).toHaveCount(0);
  } finally { await context.close(); }
});

test("explains an empty compatible target while another target has destinations", async ({page}, info) => {
  const {suffix} = seedOperators();
  const namespace = `LONG-PROJECT-KEY-${"MIGRATION-".repeat(5)}${suffix}`;
  const fixture = new Database(".e2e-data/gh-migrate.db");
  try {
    fixture.query(`INSERT INTO profile_runs(id,source_provider,source_api_url,org,state,started_at,completed_at)
      SELECT ?,source_provider,source_api_url,?,'completed','2026-01-01','2026-01-01'
      FROM profile_runs WHERE id=?`).run(`long-${suffix}`, namespace, `portal-a-${suffix}`);
  } finally { fixture.close(); }
  await page.goto(`/admin/users?q=portal-a-${suffix}`);
  await page.getByRole("link",{name:`Manage portal-a-${suffix}`}).click();
  const userUrl = page.url();
  await page.getByRole("link",{name:"Manage targets"}).click();
  const card = page.getByRole("article",{name:"GitHub Enterprise Server"});
  try {
    await card.getByRole("button",{name:"Remove bitbucket-migration-test"}).click();
    await expect(card).toContainText("No organizations listed.");
    await page.goto(userUrl);
    const access = page.getByRole("region",{name:"Migration access"});
    await chooseSource(access, namespace);
    await expect(access.getByText("GitHub Enterprise Server has no organizations yet.")).toBeVisible();
    await expect(access.getByText("test-target-org",{exact:true})).toBeVisible();
    await expect(access.getByLabel(/^Choose a source:/)).toHaveAccessibleName(`Choose a source: ${namespace} · Bitbucket Data Center · bitbucket.invalid`);
    const setup = access.getByRole("link",{name:"Add one in Setup."});
    await expect(setup).toHaveAttribute("href","/setup#target-enterprise");
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:844});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await access.screenshot({path:info.outputPath(`empty-target-${width}.png`)});
    }
    await setup.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/setup#target-enterprise$/);
    await expect(page.locator("#target-enterprise")).toHaveAttribute("aria-label","GitHub Enterprise Server");
  } finally {
    const db = new Database(".e2e-data/gh-migrate.db");
    try {
      db.query("INSERT OR IGNORE INTO target_organizations (target_profile_id,target_api_url,organization) VALUES (?,?,?)")
        .run("enterprise", "https://ghes.example/api/v3", "bitbucket-migration-test");
    } finally { db.close(); }
  }
});

test("assigned owner cancels both repositories from the import card", async ({ browser }, info) => {
  const { suffix, password } = seedOperators("owned-import");
  const context = await browser.newContext({ storageState: undefined });
  try {
    const page = await context.newPage();
    await page.goto("/login", { waitUntil: "networkidle" });
    await page.getByLabel("Username").fill(`portal-a-${suffix}`);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Profile, map, and migrate" })).toBeVisible();
    const batchId = `owned-import-${suffix}`;
    await page.getByRole("navigation", {name:"Primary"}).getByRole("link",{name:/^Migrations/}).click();
    await page.locator(`a[href="/migrate/batches/${batchId}"]`).click();
    const card = page.getByRole("article", { name: "Import 1", exact: true });
    // Wait for the scoped page to refresh its grants after hydration.
    await page.waitForResponse(response => response.url().includes(`/batches/${batchId}/__data.json`));
    await card.getByRole("button", { name: /Import 1 Waiting/ }).click();
    const action = card.getByRole("button", { name: "Cancel import" });
    const dialog = page.getByRole("dialog");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await action.focus();
      await action.scrollIntoViewIfNeeded();
      await card.screenshot({path:info.outputPath(`owned-card-${width}.png`)});
      await page.keyboard.press("Enter");
      await expect(dialog).toContainText("This cancels the whole import (2 repositories).");
      await expect(dialog.getByRole("button", { name: "Cancel import" })).toBeDisabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({path:info.outputPath(`owned-cancel-${width}.png`)});
      if (width === 1440) await page.keyboard.press("Escape");
    }
    await dialog.getByRole("textbox").fill("cancel");
    await dialog.getByRole("button", {name:"Cancel import"}).click();
    await expect(card).toContainText("Cancelled");
    await expect(action).toHaveCount(0);
    for (const tag of ["a", "b"]) {
      const response = await context.request.get(`/api/migrate/${batchId}-${tag}`);
      expect((await response.json()).state).toBe("cancelled");
    }
  } finally { await context.close(); }
});

test("assigned profile catalog refresh keeps the search, page, and expanded row", async ({ browser }, info) => {
  const { suffix, password } = seedOperators();
  const id = `portal-a-${suffix}`;
  const latestId = `new-${id}`;
  const context = await browser.newContext({ storageState: undefined });
  const db = new Database(".e2e-data/gh-migrate.db");
  try {
    const addReport = db.query(`INSERT INTO profile_runs (id, source_provider, source_api_url, org, state, started_at, completed_at)
      SELECT ?, source_provider, source_api_url, org, 'completed', ?, ? FROM profile_runs WHERE id=?`);
    for (let index = 0; index < 10; index++) {
      const time = "2022-01-01T12:00:00.000Z";
      addReport.run(`${id}-${index}`, time, time, id);
    }
    const page = await context.newPage();
    await page.goto("/login", { waitUntil: "networkidle" });
    await page.getByLabel("Username").fill(id);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Profile, map, and migrate" })).toBeVisible();
    await page.clock.install();
    await page.goto("/profile?q=PORTAL&page=2");
    await expect(page.getByRole("heading", { name: "Source profiles" })).toBeVisible();
    const badge = page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /^Profile / });
    const countBefore = (await (await context.request.get("/api/profile/count")).json()).count;
    await expect(badge).toHaveAccessibleName(`Profile ${countBefore}`);
    const original = page.locator(`a[href="/profile/${id}"]`);
    const expanded = page.locator("details").filter({ has: original });
    await expanded.locator("summary").press("Enter");
    await expect(original).toBeVisible();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.screenshot({ path: info.outputPath(`profile-refresh-before-${width}.png`) });
    }

    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const time = "2021-12-01T12:00:00.000Z";
    addReport.run(latestId, time, time, id);
    addReport.run(`other-${id}`, time, time, `portal-b-${suffix}`);
    const latest = page.locator(`a[href="/profile/${latestId}"]`);
    await page.clock.runFor(15_000);
    await expect(latest).toHaveCount(0);

    await page.evaluate(() => {
      Reflect.deleteProperty(document, "visibilityState");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.clock.runFor(15_000);
    await expect(latest).toHaveCount(1);
    await expect(badge).toHaveAccessibleName(`Profile ${countBefore + 1}`);
    const refreshedCount = await context.request.get("/api/profile/count");
    expect(await refreshedCount.json()).toEqual({ count: countBefore + 1 });
    await expect(page).toHaveURL(/\/profile\?q=PORTAL&page=2$/);
    await expect(page.getByRole("searchbox")).toHaveValue("PORTAL");
    await expect(original).toBeVisible();
    await expect(page.locator(`a[href="/profile/other-${id}"]`)).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`profile-refresh-after-${width}.png`) });
    }
  } finally {
    db.close();
    await context.close();
  }
});
