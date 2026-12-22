import { checkWizardDryRun } from "./fixtures/wizard-dry-run";
import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
	test(`Path shows the missing GHEC target authentication at ${width}px`, async ({ page }, info) => {
		await page.setViewportSize({ width, height: 850 });
		await page.route("**/api/rate-limits", route => route.fulfill({ json: {} }));
		const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
		await page.goto("/migrate/new");
		await hydrated;
		await page.getByText("Bitbucket Server", { exact: true }).click();
		await expect(page.getByRole("button", { name: /GitHub Enterprise Server/ })).toBeVisible();
		const target = page.getByRole("button", { name: /GitHub Enterprise Cloud/ });
		await expect(target).toBeDisabled();
		await expect(target).toContainText("Missing GitHub target authentication");
		await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.screenshot({ path: info.outputPath("path-target-auth.png"), fullPage: true });
	});
}

for (const width of [1440, 390]) {
  test(`assigned picker keeps one destination at ${width}px`, async ({ page }, info) => {
    const { stringify } = await import("devalue");
    await page.setViewportSize({ width, height: 900 });
    const hydrated = page.waitForRequest("**/api/rate-limits");
    await page.goto("/migrate");
    await hydrated;
    // Isolate the grouped-import interaction from live provider access.
    await page.route("**/migrate/new/__data.json*", async route => {
      const response = await route.fetch();
      const payload = await response.json();
      const assignedProjects = ["PLATFORM", "PLATFORM", "READ-ONLY", "UNPROFILED", "INFRA", "SECOND-SOURCE"].map((namespace, i) => ({
        namespace,
        assignment: { grantId: String(i), source: i === 5 ? "Bitbucket Data Center · another-bitbucket.test" : "Bitbucket Data Center · bitbucket.test", groups: false, sourceProvider:"bitbucket-server",targetOrg:i === 1 ? "operations" : "engineering",visibility:"internal",groupedImports:true,verificationHold:true, route: i === 1 ? "alternate" : i === 5 ? "other-source" : "primary", destination: i === 1 ? "github.enterprise.test / operations" : "github.enterprise.test / engineering", canMigrate: i !== 2 },
        profiledAt: i === 3 ? null : "2026-12-01",
        repositories: i === 3 ? [] : [{ path: namespace + (i === 4 ? "/automation" : "/shared-infrastructure-for-enterprise-deployments"), sizeKb: 1024 }],
      }));
      payload.nodes[0].data = JSON.parse(stringify({authEnabled:true,currentUser:{id:"operator",role:"operator",username:"operator"},activeMigrations:0,migrationCount:1,profileCount:4}));
      payload.nodes.at(-1).data = JSON.parse(stringify({assignedProjects}));
      await route.fulfill({ response, json: payload });
    });
    await page.evaluate(() => {
      const anchor = document.createElement("a");
      anchor.href = "/migrate/new";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
    });
    await expect(page.getByRole("heading",{name:"Assigned projects"})).toBeVisible();
    const all = page.getByLabel(/^Select all repositories in PLATFORM to/);
    await expect(page.getByLabel("Select all repositories in READ-ONLY")).toBeDisabled();
    await expect(page.getByText(/ · View only: you can profile it but not migrate it\./)).toBeVisible();
    await expect(page.getByText("Bitbucket Data Center · another-bitbucket.test", { exact: true })).toBeVisible();
    await expect(page.getByText(/Not profiled yet/)).toBeVisible();
    await all.first().press("Space");
    await expect(all.nth(1)).toBeDisabled();
    await expect(page.getByLabel("Select all repositories in SECOND-SOURCE")).toBeDisabled();
    await expect(page.getByText(/Different source or destination: start a separate migration for it\./)).toHaveCount(2);
    await expect(page.getByLabel("Selected repositories")).toContainText("1 repository");
    await page.getByRole("button",{name:/PLATFORM.*1 repository/}).click();
    await expect(page.getByText("shared-infrastructure-for-enterprise-deployments",{exact:true})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({path:info.outputPath("assigned-picker.png"), fullPage:true});
    const compatible = page.getByLabel("Select all repositories in INFRA");
    await compatible.check();
    await expect(page.getByLabel("Selected repositories")).toContainText("from 2 projects");
    await all.first().uncheck();
    await expect(all.nth(1)).toBeDisabled();
    await compatible.uncheck();
    await all.nth(1).check();
    await expect(page.getByLabel("Selected repositories")).toContainText("github.enterprise.test / operations");
    await page.getByRole("searchbox",{name:"Search projects"}).fill("unmatched");
    await expect(page.getByText("No matches.",{exact:true})).toBeVisible();
    await page.getByRole("searchbox",{name:"Search projects"}).fill("");
    await all.nth(1).uncheck();
    await all.first().check();
    await compatible.check();
    await page.getByRole("button",{name:"Continue to target"}).press("Enter");
    await expect(page.getByText("internal",{exact:true})).toBeVisible();
    await page.screenshot({path:info.outputPath("assigned-target.png"),fullPage:true});
    const projects = [{grantId:"0",repos:["shared-infrastructure-for-enterprise-deployments"]},{grantId:"4",repos:["automation"]}];
    let denied = true;
    await page.route("**/api/migrate/batches/preview", async route => {
      expect(route.request().postDataJSON().projects).toEqual(projects);
      if (denied) return route.fulfill({status:403,json:{error:"Selection unavailable"}});
      await route.fulfill({json:{repositoryCount:2, imports:[{sizeBytes:2048,oversized:false,repositories:[{sourceRepo:"INFRA/automation",targetRepo:"automation",sizeBytes:1024},{sourceRepo:"PLATFORM/shared-infrastructure-for-enterprise-deployments",targetRepo:"shared-infrastructure-for-enterprise-deployments",sizeBytes:1024}]}]}});
    });
    const review = page.getByRole("button",{name:"Continue to readiness"});
    await review.click();
    await expect(page.getByRole("alert")).toContainText("Selection unavailable");
    const start = page.getByRole("button",{name:"Start migration"});
    await expect(start).toBeDisabled();
    denied = false;
    const back = page.getByRole("button",{name:"Back",exact:true});
    await back.click();
    await review.click();
    await expect(start).toBeEnabled();
    const hold = page.getByRole("checkbox", { name: "Hold destination for verification" });
    await expect(hold).not.toBeChecked();
    const heldPreview = page.waitForRequest(request => request.url().endsWith("/batches/preview") &&
      request.postDataJSON().holdForVerification === true);
    await hold.press("Space");
    await heldPreview;
    await expect(page.getByText(/destination stays locked until unlock is approved/)).toBeVisible();
    await page.screenshot({path:info.outputPath(`verification-assigned-readiness-${width}.png`),fullPage:true});
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByRole("switch").press("Space");
    await expect(page.getByText("2 repositories in 2 imports")).toBeVisible();
    await page.route("**/api/migrate/batches", async route => {
      expect(route.request().postDataJSON()).toEqual({projects,groupRepositories:false,holdForVerification:true});
      await route.fulfill({json:{id:"seed-ghes-decisions-batch"},status:201});
    });
    if (width === 390) {
      await checkWizardDryRun(page, { projects, groupRepositories: false, holdForVerification: true });
      return;
    }
    await start.click();
    await expect(page).toHaveURL(/migrate\/batches\/seed-ghes-decisions-batch$/);
  });
}
