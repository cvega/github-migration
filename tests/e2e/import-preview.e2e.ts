import { checkWizardDryRun } from "./fixtures/wizard-dry-run";
import { expect, type Page, test } from "@playwright/test";
import { parse, stringify } from "devalue";
import type { BatchImportPreview } from "../../src/lib/migrate/batch-import-preview";

const targetOrg = "engineering-platform-and-shared-infrastructure";
const longName = "platform-services-and-shared-developer-infrastructure-for-enterprise-deployments";

async function openWorkflow(page: Page, provider = "bitbucket-server") {
	const hydrated = page.waitForRequest("**/api/rate-limits");
	await page.goto("/migrate");
	await hydrated;
	await page.route("**/migrate/new/__data.json*", async (route) => {
		const response = await route.fetch();
		const payload = await response.json();
		const node = payload.nodes[0];
		const data = parse(JSON.stringify(node.data));
		data.bitbucketSourceAuthReady = true;
		data.gitlabSourceAuthReady = true;
		const target = data.targetProfiles.find((profile: { platform: string }) => profile.platform === "ghes");
		target.capabilities = [{ sourceProvider: provider, status: "ready", reasons: [] }];
		target.organizations = [targetOrg];
		node.data = JSON.parse(stringify(data));
		await route.fulfill({ response, json: payload });
	});
	await page.evaluate(() => {
		const anchor = document.createElement("a");
		anchor.href = "/migrate/new";
		document.body.append(anchor);
		anchor.click();
		anchor.remove();
	});
	await page.getByText(provider === "gitlab" ? "GitLab" : "Bitbucket Server", { exact: true }).click();
	const ghesTarget = page.getByRole("button", { name: /GitHub Enterprise Server/ });
	// At desktop width both targets must fit without scrolling the picker.
	if ((page.viewportSize()?.width ?? 0) >= 1120) {
		await expect(ghesTarget).toBeInViewport({ ratio: 1 });
	}
	await page.screenshot({ path: test.info().outputPath("route-targets.png"), fullPage: true });
	await ghesTarget.click();
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	await page.getByRole("button", { name: "Batch", exact: true }).click();
	await page.getByRole("button", { name: "Paste a list" }).click();
}

for (const width of [1440, 390]) {
	for (const count of [50, 200]) {
		test(`previews ${count} repositories at ${width}px`, async ({ page }, info) => {
			await page.setViewportSize({ width, height: 900 });
			const repos = Array.from({ length: count }, (_, index) =>
				index % 50 === 0 ? `PLATFORM-${index}/${longName}` : `PLATFORM-${index - index % 50}/service-${index}`,
			);
			const imports: BatchImportPreview["imports"] = Array.from({ length: count / 50 }, (_, index) => ({
				sizeBytes: 12_000_000_000,
				oversized: false,
				repositories: repos.slice(index * 50, (index + 1) * 50).map((sourceRepo) => ({
					sourceRepo, targetRepo: sourceRepo.split("/")[1]!, sizeBytes: 240_000_000,
				})),
			}));
			let refuse = count === 50;
			await page.route("**/api/migrate/batches/preview", route => {
				const body = route.request().postDataJSON();
				expect(body.repos).toEqual(repos);
				if (refuse) return route.fulfill({ status: 400, json: { error: "Export size is unknown" } });
				return route.fulfill({ json: { repositoryCount: count, imports: body.groupRepositories ? imports : [] } });
			});
			let launched: { groupRepositories?: boolean; holdForVerification?: boolean } | undefined;
			await page.route("**/api/migrate/batches", async route => {
				launched = route.request().postDataJSON();
				await route.fulfill({ status: 409, json: { error: "Fixture stopped launch" } });
			});
			await openWorkflow(page);
			await page.getByRole("textbox", { name: /Repository list/ }).fill(repos.join("\n"));
			for (const step of ["source access", "target", "options", "readiness"]) {
				await page.getByRole("button", { name: `Continue to ${step}` }).click();
			}
			const launch = page.getByRole("button", { name: "Start migration" });
			if (refuse) {
				await expect(page.getByRole("alert")).toContainText("Export size is unknown");
				await expect(launch).toBeDisabled();
				refuse = false;
				await page.getByRole("button", { name: "Back", exact: true }).click();
				await page.getByRole("button", { name: "Continue to readiness" }).click();
			}
			const grouping = page.getByRole("switch", { name: "Group repositories into shared imports" });
			const hold = page.getByRole("checkbox", { name: "Hold destination for verification" });
			await expect(hold).not.toBeChecked();
			await expect(page.getByText(/destination unlocks automatically/)).toBeVisible();
			const table = page.getByRole("table");
			await expect(grouping).toBeChecked();
			await expect(page.getByText(`${count} repositories in ${count / 50} ${count === 50 ? "import" : "imports"}`)).toBeVisible();
			await expect(table.getByRole("columnheader", { name: "From" })).toBeVisible();
			await expect(table.getByText("PLATFORM-0")).toBeVisible();
			await expect(page.getByRole("button", { name: "Dry run" })).toBeEnabled();
			const first = table.getByRole("button", { name: "Import 1", exact: true });
			await expect(first).toHaveAttribute("aria-expanded", "false");
			await first.press("Enter");
			await expect(table.getByRole("listitem")).toHaveCount(5);
			await expect(table.getByText(`${targetOrg}/${longName}`)).toBeVisible();
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
			await page.screenshot({ path: info.outputPath(`readiness-${count}-${width}.png`), fullPage: true });
			await table.getByRole("button", { name: "Show all" }).press("Space");
			await expect(table.getByRole("listitem")).toHaveCount(50);
			await grouping.press("Space");
			await expect(table).toHaveCount(0);
			await expect(page.getByText(`${count} repositories in ${count} imports`)).toBeVisible();
			await page.getByRole("button", { name: "Back", exact: true }).click();
			await page.getByRole("button", { name: "Continue to readiness" }).click();
			await expect(grouping).not.toBeChecked();
			if (count === 50) {
				const previewRequest = page.waitForRequest(request => request.url().endsWith("/batches/preview") &&
					request.postDataJSON().holdForVerification === true);
				await hold.press("Space");
				expect((await previewRequest).postDataJSON()).toMatchObject({ groupRepositories: false, holdForVerification: true });
				await expect(page.getByText(/destination stays locked until unlock is approved/)).toBeVisible();
				await page.screenshot({ path: info.outputPath(`verification-readiness-${width}.png`), fullPage: true });
			}
			await expect(launch).toBeEnabled();
			await launch.click();
			await expect(page.getByRole("alert")).toContainText("Fixture stopped launch");
			expect(launched?.groupRepositories).toBe(false);
			expect(launched?.holdForVerification).toBe(count === 50 ? true : undefined);
			await checkWizardDryRun(page, { repos, groupRepositories: false, ...(count === 50 && { holdForVerification: true }) });
		});
	}
}

for (const width of [1440, 390]) {
	test(`GitLab mapping readiness at ${width}px`, async ({ page }, info) => {
		await page.setViewportSize({ width, height: 900 });
		const message = "2 people and 1 team in this batch need a decision";
		let decisions: NonNullable<BatchImportPreview["decisions"]> = { complete: false, message, shareAccess: "limited" };
		await page.route("**/api/migrate/batches/preview", route =>
			route.fulfill({ json: { repositoryCount: 1, imports: [], decisions } }),
		);
		await openWorkflow(page, "gitlab");
		await page.getByRole("textbox", { name: /Repository list/ }).fill(`platform/${longName}`);
		for (const step of ["source access", "target", "options", "readiness"]) {
			await page.getByRole("button", { name: `Continue to ${step}` }).click();
		}
		const launch = page.getByRole("button", { name: "Start migration" });
		await expect(launch).toBeDisabled();
		await expect(page.getByText(message)).toBeVisible();
		await expect(page.getByText(/GitLab may hide shared groups/)).toBeVisible();
		await expect(page.getByText(/Profile coverage is incomplete/)).toBeVisible();
		await page.getByRole("link", { name: "Review suggestions" }).focus();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.screenshot({ path: info.outputPath(`gitlab-readiness-${width}.png`), fullPage: true });
		decisions = { complete: true, message: "Unsupported project share", shareAccess: "unsupported" };
		await page.getByRole("button", { name: "Back", exact: true }).click();
		await page.getByRole("button", { name: "Continue to readiness" }).click();
		await expect(page.getByText(/cannot preserve extra access/)).toBeVisible();
		await expect(launch).toBeDisabled();
		await expect(page.getByText("All people and teams are mapped")).toHaveCount(0);
		await page.screenshot({ path: info.outputPath(`gitlab-blocked-${width}.png`), fullPage: true });
		decisions = { complete: false, message: null };
		await page.getByRole("button", { name: "Back", exact: true }).click();
		await page.getByRole("button", { name: "Continue to readiness" }).click();
		await expect(launch).toBeEnabled();
		await expect(page.getByText("All people and teams are mapped")).toHaveCount(0);
		decisions = { complete: true, message: null };
		await page.getByRole("switch", { name: "Group repositories into shared imports" }).press("Space");
		await expect(page.getByText("All people and teams are mapped")).toBeVisible();
	});
}

for (const width of [1440, 390]) {
	test(`people who left policy at ${width}px`, async ({ page }, info) => {
		await page.setViewportSize({ width, height: 900 });
		const host = "ghes.example";
		const sourceRepo = `PLATFORM/${longName}`;
		let left: NonNullable<NonNullable<BatchImportPreview["decisions"]>["left"]> = {
			mode: "unset", host, heading: "54 people in this batch left the company",
		};
		await page.route("**/api/migrate/batches/preview", route => route.fulfill({ json: {
			repositoryCount: 1,
			imports: left.mode === "ghost" ? [{sizeBytes: 500, oversized: false, repositories: [{sourceRepo, targetRepo: longName, sizeBytes: 500}]}] : [],
			decisions: {complete: true, message: left.mode === "ghost" ? null : left.heading, left},
		} }));
		await openWorkflow(page);
		await page.getByRole("textbox", { name: /Repository list/ }).fill(sourceRepo);
		for (const step of ["source access", "target", "options", "readiness"]) {
			await page.getByRole("button", { name: `Continue to ${step}` }).click();
		}
		const launch = page.getByRole("button", { name: "Start migration" });
		await expect(launch).toBeDisabled();
		await expect(page.getByRole("link", {name:"Choose in Setup"})).toHaveAttribute("href", "/setup#targets");
		await page.screenshot({path:info.outputPath(`unset-${width}.png`), fullPage:true});
		left = { mode: "suspended", host, existing: 17, heading: "37 people who left need a suspended account on GHES",
			csv: "source,source username,name,email,GHES login to create\nsource,former,Former,,former" };
		await page.getByRole("button", { name: "Back", exact: true }).click();
		await page.getByRole("button", { name: "Continue to readiness" }).click();
		await expect(launch).toBeDisabled();
		const download = page.waitForEvent("download");
		await page.getByRole("link", {name:"Download list (CSV)"}).click();
		expect((await download).suggestedFilename()).toBe("suspended-accounts.csv");
		const check = page.getByRole("button", {name:"Check again"});
		await check.focus();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.screenshot({path:info.outputPath(`suspended-${width}.png`), fullPage:true});
		left = {mode:"ghost", host, heading:"54 people who left will be mapped to ghost"};
		await check.press("Enter");
		await expect(page.getByText(left.heading)).toBeVisible();
		await expect(launch).toBeEnabled();
		await page.screenshot({path:info.outputPath(`ghost-${width}.png`), fullPage:true});
	});
}

for (const width of [1440,390]) {
  test(`grouped mapping suggestions at ${width}px`, async ({page}, info) => {
    await page.setViewportSize({width,height:900});
    const hydrated=page.waitForRequest("**/api/rate-limits");
    await page.goto("/migrate"); await hydrated;
    await page.route("**/mannequins/__data.json*", async route=>{
      const response=await route.fetch();
      const payload=await response.json();
      const node=payload.nodes.findLast((n:{type:string})=>n?.type==="data");
      const data=parse(JSON.stringify(node.data));
      const fixture=[
        ["Matched to an existing GHES account","John Smith","jsmith","JSmith","Map to @JSmith · Same login: jsmith"],
        ["Left the company","Raj Patel","rpatel","RPatel","Map to @RPatel (suspended) · Same login: rpatel"],
        ["Needs your choice","Min Kim","mkim",null,"Choose an existing GHES account"],
        ["Teams","platform-oncall","platform-oncall","platform-oncall","Create bitbucket-migration-test/platform-oncall"],
      ];
      data.review={source:"GitLab · gitlab.example.com",intent:"fixture",count:3,complete:true,date:"2026-12-08",repos:[`platform/${longName}`],rows:fixture.map(([group,name,login,targetLogin,detail])=>({group,name,login,targetLogin,detail,sourceIdentity:JSON.stringify(["https://gitlab.example.com/api/v4",login]),decision:"map"}))};
      node.data=JSON.parse(stringify(data)); await route.fulfill({response,json:payload});
    });
    await page.evaluate(()=>{const a=document.createElement("a");a.href="/mannequins?target=enterprise&org=bitbucket-migration-test";document.body.append(a);a.click();a.remove();});
    const approve=page.getByRole("button",{name:"Approve 3 suggestions"});
    await expect(approve).toBeEnabled(); await approve.focus();
    await expect(page.getByText("Still need a decision: mkim")).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({path:info.outputPath(`mapping-suggestions-${width}.png`),fullPage:true});
    await page.getByRole("button",{name:"Change mapping for Min Kim"}).press("Enter");
    await expect(page.getByLabel("Username",{exact:true})).toHaveValue("mkim");
  });
}
