import { Database } from "bun:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { parse, stringify } from "devalue";
import type { ApplianceWait, BatchImport, BatchImportRepository } from "../../src/lib/migrate/batch-imports";
import type { VerificationReview } from "../../src/lib/migrate/verification";
import type { BatchSummary, Migration } from "../../src/lib/migrate/types";
import { longDestination, seedRunnerRelease } from "../../src/lib/server/migrate/database/runner-acknowledgement.fixture";

const batchPath = "/migrate/batches/seed-e2e-batch-bitbucket";
const longName = "platform/shared-infrastructure-and-developer-productivity/".repeat(2) + "build-tools";
const host = "ghes.corp.example";
const organization = "engineering-platform-and-shared-infrastructure";

function makeImport(
	number: number,
	status: BatchImport["status"],
	steps: BatchImport["steps"],
	rowStatus: BatchImportRepository["status"],
): BatchImport {
	return {
		number, status, steps, host,
		projects: ["Platform Engineering and Developer Infrastructure", "PAY"],
		targetOrganization: organization,
		sizeKb: 13 * 1024 * 1024,
		repositories: Array.from({ length: 50 }, (_, index) => ({
			migrationId: index === 0 && number === 1 ? "seed-e2e-bitbucket-failed" : `fixture-${number}-${index}`,
			source: index === 0 ? longName : `platform/repository-${index + 1}`,
			target: `${organization}/${index === 0 ? "build-tools-with-a-long-target-repository-name" : `repository-${index + 1}`}`,
			sizeKb: 256_000,
			status: rowStatus,
		})),
	};
}

const pending = { Export: "Pending", Check: "Pending", Upload: "Pending", Map: "Pending", Import: "Pending", Unlock: "Pending" } satisfies BatchImport["steps"];
const exported = { ...pending, Export: "Complete" } satisfies BatchImport["steps"];
const uploaded = { ...exported, Check: "Complete", Upload: "Complete" } satisfies BatchImport["steps"];

const beforeUpload = makeImport(1, "Failed", { ...exported, Check: "Failed" }, "In export");
const missing = beforeUpload.repositories[49]!;
const failed = {
	...beforeUpload,
	repositories: [...beforeUpload.repositories.slice(0, -1), { ...missing, status: "Missing from export" }],
	failures: [{ kind: "missing", repositories: [missing.source] }],
} satisfies BatchImport;

const afterStart = {
	...makeImport(1, "Needs an administrator", { ...uploaded, Map: "Complete", Import: "Failed" }, "Failed"),
	failureMessage: "Check the import on GHES before continuing. Its outcome requires manual verification.",
};
const review = {
	...makeImport(2, "Needs review", { ...uploaded, Map: "Needs review" }, "Uploaded"),
	failures: [
		{ kind: "mapping", subject: "people", names: ["j.doe", "ops-bot", "a.lee", "m.kim", "r.patel", "c.vega", "g.hill"] },
		{ kind: "mapping", subject: "teams", names: ["platform"] },
	],
} satisfies BatchImport;
const running = makeImport(3, "Running", { ...uploaded, Map: "Complete", Import: "Running" }, "Importing");
const waiting = { ...makeImport(4, "Waiting", pending, "Waiting"), waitsFor: 3 };

async function showImports(page: Page, imports: BatchImport[], reviewOnly = false, scoped = false, batch: Partial<BatchSummary> = {}, wait?: () => ApplianceWait | null, verification?: () => VerificationReview) {
	const hydrated = page.waitForRequest("**/api/rate-limits");
	await page.goto("/migrate");
	await hydrated;
	await page.route("**/migrate/batches/seed-e2e-batch-bitbucket/__data.json*", async (route) => {
		const response = await route.fetch();
		const payload = await response.json();
		const node = payload.nodes.at(-1);
		const data: {
			restartableCount: number;
			migrations: { data: Migration[]; total: number };
			applianceWait?: ApplianceWait | null;
			scoped: boolean;
			batch: BatchSummary;
			imports?: BatchImport[];
			mappingReviews?: BatchImport[];
			verificationReviews?: Record<string, VerificationReview>;
		} = parse(JSON.stringify(node.data));
		data.scoped = scoped;
		if (verification) {
			const member = imports[0]?.repositories[0]?.migrationId ?? data.migrations.data[0]!.id;
			const receipt = verification();
			data.verificationReviews = { [member]: receipt };
			if (!imports.length) {
				data.migrations.data = data.migrations.data.slice(0, 1).map(row => ({
					...row, state: "awaiting_verification", failureReason: null,
					targetOrg: receipt.target.organization, targetRepo: receipt.target.repositories[0]!,
				}));
			}
		}
		if (wait) data.applianceWait = wait();
		if (reviewOnly) data.mappingReviews = imports;
		else if (imports.length) data.imports = imports;
		else delete data.imports;
		data.batch.totalCount = imports.length * 50 + (reviewOnly ? 1 : 0);
		data.batch.failedCount = scoped ? 0 : reviewOnly ? 1 : 50;
		data.batch.runningCount = imports.length === 4 ? 50 : 0;
		data.batch.pendingCount = imports.length === 4 ? 50 : 0;
		data.batch.reconciliationRequiredCount = scoped ? data.batch.totalCount : reviewOnly || imports.length === 4 ? 50 : 0;
		Object.assign(data.batch, batch);
		if (!imports.length && batch.reconciliationRequiredCount) {
			const stopped = { ...data.migrations.data[0]!, state: "reconciliation_required" as const, failureReason: null };
			data.restartableCount = 0;
			data.migrations.total = 2;
			data.migrations.data = [stopped, {
				...stopped, id: "next", sourceRepo: "next", targetRepo: "next", state: "queued", completedAt: null,
			}];
		}
		node.data = JSON.parse(stringify(data));
		await route.fulfill({ response, json: payload });
	});
	// Use the real SvelteKit navigation so the fixture replaces only the batch's page data.
	await page.evaluate((path) => {
		const anchor = document.createElement("a");
		anchor.href = path;
		document.body.append(anchor);
		anchor.click();
		anchor.remove();
	}, batchPath);
	await expect(page.getByRole("heading", { name: reviewOnly ? "Imports needing mapping review" : imports.length ? "Imports" : "Repository migrations", exact: true })).toBeVisible();
}

async function verifyLayout(page: Page, width: number, name: string) {
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	if (process.env.IMPORTS_SCREENSHOT_DIR) {
		const path = `${process.env.IMPORTS_SCREENSHOT_DIR}/${name}-${width}.png`;
		if (name === "standalone-queue") await page.getByRole("region", { name: "Batch progress" }).screenshot({ path });
		else if (name === "owned-results") await page.getByRole("main").screenshot({ path });
		else await page.screenshot({ path, fullPage: true });
	}
}

for (const width of [390, 1440]) {
	for (const grouped of [true, false]) {
		test(`acknowledges an exact ${grouped ? "grouped" : "ungrouped"} runner release at ${width}px`, async ({ page }) => {
			await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
			const batch = `seed-e2e-runner-release-${width}-${crypto.randomUUID()}`;
			using db = new Database(".e2e-data/gh-migrate.db");
			db.run("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
			const { leader } = seedRunnerRelease(db, batch, 1, grouped);
			const screenshot = grouped ? "runner-release" : "ungrouped-runner-release";
			try {
				const hydrated = page.waitForRequest("**/api/rate-limits");
				await page.goto(`/migrate/batches/${batch}`);
				await hydrated;
				const card = grouped
					? page.getByRole("article", { name: "Import 1" })
					: page.getByRole("region", { name: "Repository migrations" });
				if (!grouped) {
					await expect(card.getByRole("link", { name: `PAY/${leader}` })).toBeVisible();
					await expect(page.getByRole("heading", { name: "Imports", exact: true })).toHaveCount(0);
					await verifyLayout(page, width, `${screenshot}-entry`);
				}
				const button = card.getByRole("button", { name: "Acknowledge release" });
				await expect(button).toBeVisible();
				await expect(card.getByRole("button", { name: /restart|continue|start over/i })).toHaveCount(0);
				await button.focus();
				await page.keyboard.press("Enter");
				const dialog = page.getByRole("dialog");
				const list = dialog.getByRole("region", { name: "Affected repositories" });
				await expect(list.getByRole("listitem")).toHaveText(grouped ? [longDestination, "engineering/billing-renamed"] : [longDestination]);
				const submit = dialog.getByRole("button", { name: "Acknowledge", exact: true });
				await expect(submit).toBeDisabled();
				await verifyLayout(page, width, `${screenshot}-confirmation`);
				await page.setViewportSize({ width: width === 390 ? 320 : 1024, height: 844 });
				await expect(submit).toBeInViewport();
				expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
				await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });

				const releasedAt = db.query<{ released_at: string }, [string]>(
					"SELECT released_at FROM ghes_import_jobs WHERE migration_id = ?",
				).get(leader)!.released_at;
				db.run("UPDATE ghes_import_jobs SET released_at = ? WHERE migration_id = ?", ["2026-01-01T00:00:00.000Z", leader]);
				await dialog.getByRole("textbox").fill("acknowledge");
				await submit.focus();
				await page.keyboard.press("Enter");
				await expect(dialog.getByRole("alert")).toContainText("The saved runner release changed.");
				await expect(card.getByText(/Runner release acknowledged/)).toHaveCount(0);
				await verifyLayout(page, width, `${screenshot}-stale`);

				db.run("UPDATE ghes_import_jobs SET released_at = ? WHERE migration_id = ?", [releasedAt, leader]);
				await submit.click();
				await expect(dialog).toBeHidden();
				const status = card.getByRole("status");
				await expect(status).toContainText("Runner release acknowledged by e2e-admin");
				await expect(status.locator("time")).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}T/);
				await expect(card).toContainText("Needs an administrator");
				await expect(grouped ? card.getByRole("button", { name: /^Import 1/ }) : status).toBeFocused();
				await verifyLayout(page, width, `${screenshot}-acknowledged`);
				await page.reload();
				await expect(card.getByRole("status")).toContainText("Runner release acknowledged by e2e-admin");
			} finally {
				db.run("DELETE FROM migrations WHERE batch_id = ?", [batch]);
			}
		});
	}

	for (const scoped of [false, true]) {
		test(`prioritizes standalone reconciliation for ${scoped ? "operator" : "admin"} at ${width}px`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await showImports(page, [], false, scoped, {
				groupRepositories: false, sourceProvider: "bitbucket-server", targetPlatform: "ghes",
				mixedRoute: false, totalCount: 2, queuedCount: 1, failedCount: 0, reconciliationRequiredCount: 1,
			}, () => scoped ? { reason: "active", batchId: "seed-e2e-batch-one" } : { reason: "unconfirmed" });
			await expect(page.getByText("Queue paused", { exact: true })).toBeVisible();
			const progress = page.getByRole("region", { name: "Batch progress" });
			await expect(progress).toContainText("Review the migrations marked for reconciliation");
			await expect(progress).not.toContainText(/This import (starts automatically|will start)/);
			await expect(progress.getByRole("link")).toHaveCount(0);
			await expect(progress.getByRole("button", { name: "Cancel all" })).toHaveCount(scoped ? 0 : 1);
			await verifyLayout(page, width, scoped ? "operator-reconciliation" : "admin-reconciliation");
		});
	}

	test(`refreshes the scoped appliance wait at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const batch = {
			runningCount: 0, groupRepositories: true, sourceProvider: "gitlab", targetPlatform: "ghes",
			mixedRoute: false, queuedCount: 50, reconciliationRequiredCount: 0,
		} satisfies Partial<BatchSummary>;
		let wait: ApplianceWait | null = { reason: "active", batchId: "seed-e2e-batch-one" };
		const entry = { ...makeImport(1, "Waiting", pending, "Waiting"), host: "" };
		await showImports(page, [entry], false, true, batch, () => wait);
		const notice = page.getByRole("region", { name: "Batch progress" }).getByRole("status");
		await expect(notice).toContainText("Waiting for the appliance. This import starts automatically");
		const link = notice.getByRole("link", { name: "View blocking batch" });
		await expect(link).toHaveAttribute("href", "/migrate/batches/seed-e2e-batch-one");
		await link.focus();
		await expect(link).toBeFocused();
		await verifyLayout(page, width, "active-appliance");

		wait = { reason: "unconfirmed" };
		await expect(notice).toHaveText("Waiting for appliance verification. An earlier operation may still be running. This import will start when the appliance is available.", { timeout: 10000 });
		await expect(notice.getByRole("link")).toHaveCount(0);
		await expect(page.getByRole("button", { name: /approve|release|restart|continue/i })).toHaveCount(0);
		await verifyLayout(page, width, "unconfirmed-appliance");

		wait = null;
		batch.queuedCount = 0;
		batch.runningCount = 50;
		Object.assign(entry, { status: "Running" });
		await expect(notice).toHaveCount(0, { timeout: 10000 });
		await expect(page.getByRole("article", { name: "Import 1" })).toContainText("Running");
	});

	test(`keeps the owner's review separate from active appliance work at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const owned = {
			...makeImport(1, "Needs review", { ...uploaded, Map: "Needs review" }, "Uploaded"),
			mappingReview: { message: "Every person and team has a saved mapping decision. Continue the import.", continueMember: "fixture-1" },
		};
		const imports = [owned, { ...running, number: 2 }, { ...waiting, number: 3, waitsFor: undefined }];
		await showImports(page, imports.map((entry) => ({ ...entry, host: "" })), false, true, {
			groupRepositories: true, sourceProvider: "gitlab", targetPlatform: "ghes", mixedRoute: false,
			runningCount: 50, queuedCount: 50, reconciliationRequiredCount: 50,
		}, () => ({ reason: "active", importNumber: 2 }));
		const progress = page.getByRole("region", { name: "Batch progress" });
		await expect(progress.getByRole("status")).toContainText("See import 2.");
		await expect(progress.getByRole("link")).toHaveCount(0);
		const button = page.getByRole("button", { name: "Continue import" });
		await expect(button).toBeEnabled();
		await button.focus();
		await expect(button).toBeFocused();
		await verifyLayout(page, width, "review-and-wait");
	});

	test(`shows owned read-only results at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const entry = { ...review, failures: undefined, failureMessage: "This import is paused for identity mapping review." };
		const unknown = { ...afterStart, failureMessage: "An administrator needs to verify the import outcome on GitHub Enterprise Server. No action is required from you." };
		await showImports(page, [unknown, entry], false, true);
		const card = page.getByRole("article", { name: "Import 2", exact: true });
		await expect(card.getByText(entry.failureMessage)).toBeVisible();
		await expect(page.getByText(unknown.failureMessage)).toBeVisible();
		await expect(page.getByRole("heading", { name: "Batch Migration" }).locator("..")).toContainText("Needs an administrator");
		await expect(page.getByRole("button", { name: /Continue import|Cancel import|Restart import/ })).toHaveCount(0);
		await expect(page.getByRole("link", { name: "Open Mappings" })).toHaveCount(0);
		const toggle = card.getByRole("button", { name: /^Import 2 Needs review/ });
		await toggle.focus();
		await page.keyboard.press("Enter");
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await page.keyboard.press("Space");
		await verifyLayout(page, width, "owned-results");
	});

	test(`shows a kept export awaiting decisions at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await showImports(page, [{
			...makeImport(2, "Needs review", { ...exported, Check: "Needs review" }, "In export"),
			mappingReview: {
				reviewLabel: "Review 2 people",
				continueMember: null,
				message: "2 people in this export have no decision: j.doe, ops-bot. Nothing was uploaded and the export is kept. Decide on them, then continue.",
			},
		}], true);
		const card = page.getByRole("article", { name: "Import 2", exact: true });
		const link = card.getByRole("link", { name: "Review 2 people" });
		await link.focus();
		await expect(link).toBeFocused();
		await expect(card.getByRole("button", { name: "Continue import" })).toBeDisabled();
		await verifyLayout(page, width, "archive-review");
	});

	test(`continues a mapping review from the import card at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const entry = {
			...review, failures: [], mappingReview: {
				message: "7 people in this import aren't mapped on ghes.corp.example: j.doe, ops-bot, a.lee, m.kim, r.patel and 2 more. Nothing has been imported. Map them, then continue the import.",
				continueMember: "seed-e2e-bitbucket-failed",
			},
		};
		await showImports(page, [entry], true);
		const card = page.getByRole("article", { name: "Import 2", exact: true });
		const button = card.getByRole("button", { name: "Continue import" });
		await card.getByRole("link", { name: "Open Mappings" }).focus();
		await page.keyboard.press("Tab");
		await expect(button).toBeFocused();
		await verifyLayout(page, width, "mapping-review");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("alert").filter({hasText:"This import is no longer available to continue."})).toBeVisible();
	});

	test(`shows grouped Check failure with 50 repositories at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await showImports(page, [failed]);
		const card = page.getByRole("article", { name: "Import 1", exact: true });
		const toggle = card.getByRole("button", { name: /^Import 1 Failed/ });
		await expect(toggle).toHaveAttribute("aria-expanded", "true");
		await expect(toggle).toContainText("Check (Failed)");
		await expect(card).toContainText("so nothing from this import was uploaded");
		await expect(card.getByRole("listitem")).toHaveCount(1);
		await card.getByRole("button", { name: "All 50" }).click();
		await expect(card.getByRole("listitem")).toHaveCount(25);
		await expect(card.getByRole("listitem").first()).toContainText(missing.source);
		await expect(card.getByRole("link", { name: longName })).toHaveAttribute("href", "/migrate/seed-e2e-bitbucket-failed");
		await verifyLayout(page, width, "imports-50");
		const pagination = card.getByRole("navigation", { name: "Pagination" });
		await expect(pagination).toContainText("1-25 of 50");
		await pagination.getByRole("button", { name: "Next" }).press("Enter");
		await expect(pagination).toContainText("26-50 of 50");
		await expect(card.getByRole("listitem")).toHaveCount(25);
		await expect(card.getByRole("listitem").first()).toContainText("platform/repository-25");
		await toggle.focus();
		await page.keyboard.press("Enter");
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await page.keyboard.press("Space");
		await expect(pagination).toContainText("26-50 of 50");
	});

	test(`shows 200 repositories across import states at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await showImports(page, [afterStart, review, running, waiting]);
		const stopped = page.getByRole("article", { name: "Import 1", exact: true });
		const needsReview = page.getByRole("article", { name: "Import 2", exact: true });
		const active = page.getByRole("article", { name: "Import 3", exact: true });
		const queued = page.getByRole("article", { name: "Import 4", exact: true });
		await expect(page.getByText("200 repositories in 4 imports")).toBeVisible();
		await expect(stopped).toContainText("Needs an administrator");
		await expect(stopped).toContainText("Its outcome requires manual verification.");
		const waitNotice = "Later imports in this batch wait until an administrator resolves this one.";
		const failureMessage = stopped.locator("p").filter({ hasText: afterStart.failureMessage });
		await expect(failureMessage.locator("xpath=following-sibling::*[1]")).toHaveText(waitNotice);
		await expect(needsReview.getByText(waitNotice, { exact: true })).toHaveCount(0);
		await expect(stopped.getByRole("button")).toHaveCount(1);
		await expect(stopped.getByRole("listitem")).toHaveCount(0);
		await expect(needsReview).toContainText("j.doe, ops-bot, a.lee, m.kim, r.patel and 2 more");
		await expect(needsReview.getByRole("link", { name: "Open Mappings" })).toHaveAttribute("href", "/mannequins");
		await expect(active).toContainText("Import (Running)");
		await expect(queued.getByRole("button")).toHaveAttribute("aria-expanded", "false");
		await verifyLayout(page, width, "imports-200");
		await queued.getByRole("button").click();
		await expect(queued).toContainText(`Starts when import 3 finishes. ${host} runs one import at a time.`);
		await active.getByRole("button", { name: "Failed 0" }).click();
		await expect(active).toContainText("No repositories match this filter.");
	});
}

test("shows the paused queue and restart guidance on a standalone operator batch", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await showImports(page, [], false, true, {
		groupRepositories: false, sourceProvider: "bitbucket-server", targetPlatform: "ghes",
		mixedRoute: false, totalCount: 2, queuedCount: 1, failedCount: 1,
	});
	await expect(page.getByText("Queue paused", { exact: true })).toBeVisible();
	await expect(page.getByText(/Restart failed migrations to resume this batch\./)).toBeVisible();
	await expect(page.getByRole("button", { name: /Restart|Cancel all/ })).toHaveCount(0);
	await verifyLayout(page, 390, "standalone-queue");
});

test("keeps queue guidance out of a scoped shared-import fallback", async ({ page }) => {
	await showImports(page, [], false, true, {
		groupRepositories: true, sourceProvider: "bitbucket-server", targetPlatform: "ghes",
		mixedRoute: false, totalCount: 2, queuedCount: 1, failedCount: 1,
	});
	await expect(page.getByText("Queue paused", { exact: true })).toHaveCount(0);
	await expect(page.getByText(/Restart failed migrations to resume/)).toHaveCount(0);
});

test("retains the administrator import count alongside excluded repositories", async ({ page }) => {
	await showImports(page, [running], false, false, { totalCount: 51 });
	await expect(page.getByText("51 repositories in 1 import")).toBeVisible();
	await expect(page.getByRole("heading", { name: "Repository migrations" })).toBeVisible();
});

test("keeps completed imports collapsed", async ({ page }) => {
	const complete = makeImport(2, "Succeeded", { ...uploaded, Map: "Complete", Import: "Complete", Unlock: "Complete" }, "Succeeded");
	await showImports(page, [complete]);
	await expect(page.getByRole("article", { name: "Import 2", exact: true }).getByRole("button")).toHaveAttribute("aria-expanded", "false");
});

for (const width of [390, 1440]) {
	test(`confirms whole-import actions with the keyboard at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const target = beforeUpload.repositories[0]!;
		const actions = { member: target.migrationId, canRestart: true, canCancel: false };
		const checked = {
			...beforeUpload, actions,
			repositories: [{ ...target, status: "Missing from export" as const }, ...beforeUpload.repositories.slice(1)],
			failures: [{ kind: "missing", repositories: [target.source] }],
		} satisfies BatchImport;
		const active = { ...running, actions: { ...actions, canRestart: false, canCancel: true } };
		const unknown = { ...afterStart, number: 6, repositories: makeImport(6, "Needs an administrator", pending, "Failed").repositories };
		let omitMissing: boolean | undefined;
		let cancelled = false;
		await page.route(`**/api/migrate/${target.migrationId}/restart`, async (route) => {
			expect(route.request().method()).toBe("POST");
			omitMissing = route.request().postDataJSON().withoutMissing;
			await route.fulfill({ status: 409, json: { error: "The import changed. Reload and try again." } });
		});
		await page.route(`**/api/migrate/${target.migrationId}`, async (route) => {
			expect(route.request().method()).toBe("DELETE");
			cancelled = true;
			await route.fulfill({ json: { status: "cancelled" } });
		});
		await showImports(page, [checked, active, unknown, waiting]);
		const card = page.getByRole("article", { name: "Import 1", exact: true });
		const unknownCard = page.getByRole("article", { name: "Import 6", exact: true });
		await expect(unknownCard).toContainText("Needs an administrator");
		await expect(unknownCard.getByRole("button", { name: /Restart|Continue/ })).toHaveCount(0);
		await expect(unknownCard.getByRole("listitem")).toHaveCount(0);
		await verifyLayout(page, width, "grouped-actions");
		const restart = card.getByRole("button", { name: "Restart import" });
		await restart.focus();
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog");
		await expect(dialog).toContainText("whole import (50 repositories)");
		await expect(dialog.getByRole("button", { name: "Restart import" })).toBeDisabled();
		await page.keyboard.press("Escape");
		await expect(page.locator("dialog")).toHaveCount(0);
		await expect(restart).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(card.getByRole("button", { name: "Restart without build-tools" })).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(dialog).toContainText("49 repositories export again");
		await verifyLayout(page, width, "restart-without-confirmation");
		await page.keyboard.press("Tab");
		await expect(dialog.getByRole("textbox")).toBeFocused();
		await page.keyboard.type("restart");
		await page.keyboard.press("Tab");
		await page.keyboard.press("Tab");
		await page.keyboard.press("Enter");
		await expect(dialog.getByRole("alert")).toContainText("The import changed.");
		expect(omitMissing).toBe(true);
		await page.keyboard.press("Escape");
		await expect(page.locator("dialog")).toHaveCount(0);

		await restart.focus();
		await page.keyboard.press("Enter");
		await dialog.getByRole("textbox").fill("restart");
		await dialog.getByRole("button", { name: "Restart import" }).click();
		await expect(dialog.getByRole("alert")).toContainText("The import changed.");
		expect(omitMissing).toBe(false);
		await page.keyboard.press("Escape");
		await expect(page.locator("dialog")).toHaveCount(0);

		await page.getByRole("button", { name: "Cancel import" }).click();
		await expect(dialog).toContainText("This cancels the whole import (50 repositories).");
		await verifyLayout(page, width, "cancel-import-confirmation");
		await dialog.getByRole("textbox").fill("cancel");
		const refreshed = page.waitForResponse((response) => response.url().includes(`${batchPath}/__data.json`));
		await dialog.getByRole("button", { name: "Cancel import" }).click();
		await (await refreshed).finished();
		await expect(dialog).toBeHidden();
		expect(cancelled).toBe(true);
	});
}

for (const width of [1440, 390]) {
	test(`assigned verification evidence and keyboard approval at ${width}px`, async ({ page }, info) => {
		await page.setViewportSize({ width, height: 900 });
		const held = makeImport(1, "Awaiting verification", { ...uploaded, Map: "Complete", Import: "Complete" }, "Awaiting verification");
		const longDestination = "platform-permissions-and-shared-developer-infrastructure-for-enterprise-deployments";
		const token = "a".repeat(64);
		const receipt: VerificationReview = {
			status: "awaiting_verification", guid: "verification-test-guid", checkedAt: "2026-12-10T00:00:00Z",
			target: { host, organization, repositories: [longDestination, "service-api", "release-pipeline"] },
			audit: { failedRecords: 0, checkedTeams: true },
			pendingGrants: [{ repository: longDestination, team: "platform-operations", permission: "push" }],
			approval: null, token,
		};
		held.repositories = held.repositories.slice(0, receipt.target.repositories.length).map((repository, index) => ({
			...repository, target: `${organization}/${receipt.target.repositories[index]}`,
		}));
		let stale = true;
		let accepted = 0;
		await page.route("**/api/migrate/*/verification", route => {
			expect(route.request().method()).toBe("POST");
			expect(new URL(route.request().url()).pathname).toBe(`/api/migrate/${held.repositories[0]!.migrationId}/verification`);
			expect(route.request().postDataJSON()).toEqual({ token });
			if (stale) return route.fulfill({ status: 409, json: { message: "Verification approval is no longer available. Reload the import." } });
			accepted++;
			receipt.status = "approved";
			receipt.token = null;
			return route.fulfill({ status: 202, json: { queued: true } });
		});
		await showImports(page, [held], false, true, {
			totalCount: held.repositories.length, failedCount: 0, queuedCount: 0, succeededCount: 0, reconciliationRequiredCount: 0,
		}, undefined, () => receipt);
		const trigger = page.getByRole("button", { name: "Unlock repositories" });
		await expect(trigger).toHaveCount(1);
		await expect(trigger).toBeVisible();
		await expect(page.getByText("Import audit passed", { exact: false })).toBeVisible();
		await expect(page.getByText("Team grants pending after unlock")).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.screenshot({ path: info.outputPath(`verification-held-${width}.png`), fullPage: true });
		await trigger.press("Enter");
		const dialog = page.getByRole("dialog", { name: "Unlock repositories?" });
		await expect(dialog).toHaveCount(1);
		const confirm = dialog.getByRole("button", { name: "Unlock repositories" });
		await expect(confirm).toBeDisabled();
		await expect(dialog.getByRole("listitem")).toHaveText(receipt.target.repositories.map(name => `${organization}/${name}`));
		await dialog.getByRole("textbox").fill("unlock");
		await page.screenshot({ path: info.outputPath(`verification-confirmation-${width}.png`) });
		await confirm.press("Enter");
		await expect(dialog.getByRole("alert")).toContainText("Verification approval is no longer available");
		await expect(confirm).toBeDisabled();
		await dialog.getByRole("textbox").press("Escape");
		await expect(trigger).toBeFocused();
		await expect(trigger).toHaveAttribute("aria-expanded", "false");
		if (width === 390) {
			await trigger.press("Enter");
			const destinations = receipt.target.repositories;
			receipt.token = null;
			receipt.target.repositories = [longDestination];
			await expect(dialog).toHaveCount(0, { timeout: 8000 });
			await expect(page.getByRole("heading", { name: "Awaiting verification" })).toBeFocused();
			await expect(trigger).toHaveCount(0);
			receipt.target.repositories = destinations;
			receipt.token = token;
			await expect(trigger).toBeVisible({ timeout: 8000 });
			await expect(dialog).toHaveCount(0);
		}
		stale = false;
		await trigger.press("Enter");
		await dialog.getByRole("textbox").fill("unlock");
		await confirm.press("Enter");
		await expect(dialog).toHaveCount(0);
		const queued = page.getByRole("heading", { name: "Unlock approved and queued" });
		await expect(queued).toBeFocused();
		await expect(trigger).toHaveCount(0);
		expect(accepted).toBe(1);

		// A scoped receipt contains only the repositories and grants visible to the operator.
		receipt.status = "awaiting_verification";
		receipt.approval = null;
		receipt.target.repositories = [longDestination];
		await showImports(page, [], false, true, {
			totalCount: 1, failedCount: 0, queuedCount: 0, succeededCount: 0,
		}, undefined, () => receipt);
		await expect(page.getByRole("heading", { name: "Awaiting verification" })).toBeVisible();
		await expect(page.getByRole("region", { name: "Awaiting verification" })
			.getByText(`${organization}/${longDestination}`, { exact: true })).toBeVisible();
		await expect(page.getByText("release-pipeline", { exact: false })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Unlock repositories" })).toHaveCount(0);
		await page.screenshot({ path: info.outputPath(`verification-assigned-${width}.png`), fullPage: true });

		// A standalone migration shows the passed audit separately from a failed grant restoration.
		await page.route("**/migrate/seed-e2e-bitbucket-failed/__data.json*", async route => {
			const response = await route.fetch();
			const payload = await response.json();
			const node = payload.nodes.at(-1);
			const data = parse(JSON.stringify(node.data));
			data.migration.state = "reconciliation_required";
			data.migration.targetOrg = organization;
			data.migration.targetRepo = longDestination;
			data.verification = { ...receipt, status: "reconciliation_required", grantRestorationFailed: true };
			data.manualReview = true;
			data.events = [{
				migrationId: data.migration.id, eventType: "step", phase: "IMPORTING_METADATA",
				payload: { message: "GHES import audit passed" }, createdAt: receipt.checkedAt,
			}, {
				migrationId: data.migration.id, eventType: "step", phase: null,
				payload: { executorPhase: "unlocking", message: "Unlocking verified GHES import" },
				createdAt: receipt.checkedAt,
			}];
			node.data = JSON.parse(stringify(data));
			await route.fulfill({ response, json: payload });
		});
		await page.locator('a[href="/migrate/seed-e2e-bitbucket-failed"]').click();
		await expect(page.getByText("Import audit passed", { exact: false })).toBeVisible();
		await expect(page.getByText("Team grant restoration failed after unlock", { exact: false })).toBeVisible();
		await expect(page.getByRole("button", { name: "Unlock repositories" })).toHaveCount(0);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
		await page.screenshot({ path: info.outputPath(`verification-grant-failure-${width}.png`), fullPage: true });
	});
}

for (const width of [390, 1440]) {
	test(`focuses on one import and expands its checks at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const completed = makeImport(1, "Succeeded", {
			...uploaded, Map: "Complete", Import: "Complete", Unlock: "Complete",
		}, "Succeeded");
		await showImports(page, [completed, running, waiting]);

		const rail = page.getByRole("group", { name: "Choose an import" });
		const active = rail.getByRole("button", { name: /Import 3 Running/ });
		await expect(active).toHaveAttribute("aria-pressed", "true");
		const card = page.getByRole("article", { name: "Import 3", exact: true });
		await expect(card.getByRole("heading", { name: "Repositories" })).toBeVisible();
		const checks = card.getByText("View checks", { exact: true });
		await expect(card.getByRole("list", { name: "Import checks" })).toBeHidden();
		await verifyLayout(page, width, "import-focus");
		await checks.click();
		await expect(card.getByRole("list", { name: "Import checks" })).toContainText("Import repositories");
		await verifyLayout(page, width, "import-focus-checks");

		const search = card.getByRole("searchbox", { name: "Search repositories" });
		const pagination = card.getByRole("navigation", { name: "Pagination" });
		await pagination.getByRole("button", { name: "Next" }).click();
		await expect(pagination).toContainText("26-50 of 50");
		await search.fill("repository-2");
		await expect(card.getByRole("list", { name: "Repositories" }).getByRole("listitem").first()).toContainText("platform/repository-2");
		await expect(pagination).toBeHidden();
		await search.fill("no-such-repository");
		await expect(card.getByText("No repositories match this filter.")).toBeVisible();
		const done = rail.getByRole("button", { name: /Import 1 Succeeded/ });
		await done.focus();
		await page.keyboard.press("Enter");
		await expect(done).toHaveAttribute("aria-pressed", "true");
		await expect(page.getByRole("article", { name: "Import 1", exact: true })).toContainText("All import checks completed");
		await expect(card).toHaveCount(0);
	});
}
