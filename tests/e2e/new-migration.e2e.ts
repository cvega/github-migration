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
    // Exercise the staged page without opening the operator's production route.
    await page.route("**/migrate/new/__data.json*", async route => {
      const response = await route.fetch();
      const payload = await response.json();
      const assignedProjects = ["PLATFORM", "PLATFORM", "READ-ONLY", "UNPROFILED", "INFRA", "SECOND-SOURCE"].map((namespace, i) => ({
        namespace,
        assignment: { grantId: String(i), source: i === 5 ? "Bitbucket Data Center · another-bitbucket.test" : "Bitbucket Data Center · bitbucket.test", groups: false, route: i === 1 ? "alternate" : i === 5 ? "other-source" : "primary", destination: i === 1 ? "github.enterprise.test / operations" : "github.enterprise.test / engineering", canMigrate: i !== 2 },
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
  });
}
