import { expect, type Page, type TestInfo, test } from "@playwright/test";
import type {
	EvidenceGroup,
	IdentityPreflight,
	PreflightDecision,
	PreflightIdentity,
} from "../../src/lib/migrate/ghes-evidence";

// The review stage for a GHES destination: names the listed repositories bring
// that already exist on GHES, grouped by evidence, approved by group or decided
// one by one, and a launch that starts only the repositories whose names are
// all decided. The e2e server has no appliance or source to read, so the name
// check, the approvals and decisions, and the launch are answered here with the
// same shapes the server returns; the server's own behavior is covered by its
// offline tests. The failure at import with a named cause is covered by
// ghes-decisions.e2e.ts.
const SIZES = [
	[1280, 800],
	[1024, 768],
	[390, 844],
] as const;
const REPOSITORIES = ["PROF01/api", "PROF01/web", "PROF01/docs"];
const LONG_NAME = `release-${"automation-".repeat(8)}bot`;
const USER = "ghe-migrator:bitbucket-server";

function user(name: string, evidence: string[], extra: Partial<PreflightIdentity> = {}) {
	return {
		ref: `ref-${name}`,
		sourceKind: USER,
		kind: "user",
		sourceLabel: name,
		sourceRecognized: true,
		existing: name,
		evidence,
		proposedTarget: null,
		suggestedSeparate: `${name.slice(0, 29)}-bitbucket`,
		reservedLogin: false,
		decision: null,
		...extra,
	} satisfies PreflightIdentity;
}

const GROUPS: { group: EvidenceGroup; identities: PreflightIdentity[] }[] = [
	{
		group: "service-reserved",
		identities: [
			user("admin", ["Reserved login on GitHub", "admin@corp.example against no email on ghes.example"], {
				existing: null,
				reservedLogin: true,
				proposedTarget: "admin-bitbucket",
			}),
			user("buildbot", ["Bot or service account in Bitbucket", "No email in Bitbucket Data Center"], {
				proposedTarget: "buildbot-bitbucket",
			}),
		],
	},
	{
		group: "deactivated",
		identities: [
			user("alee", ["Deactivated in Bitbucket", "a.lee@corp.example against a.lee@corp.example"], {
				proposedTarget: "alee-bitbucket",
			}),
		],
	},
	{
		group: "same-email",
		identities: [
			user("jsmith", ["j.smith@corp.example against j.smith@corp.example"], { proposedTarget: "jsmith" }),
			user("pkumar", ["p.kumar@corp.example against p.kumar@corp.example"], { proposedTarget: "pkumar" }),
		],
	},
	{
		group: "needs-review",
		identities: [
			user("mlopez", ["m.lopez@corp.example against mlopez@contractor.example"]),
			user("tnguyen", ["Active state not reported by Bitbucket Data Center", "No email in Bitbucket Data Center"]),
			user(LONG_NAME, ["Account type not reported by Bitbucket Data Center", "No email in Bitbucket Data Center"]),
		],
	},
	{
		group: "teams",
		identities: [
			{
				...user("PROF01 / project_admin_access", []),
				ref: "ref-team",
				sourceKind: `${USER}:team`,
				kind: "team",
				existing: "project_admin_access",
				proposedTarget: "project_admin_access",
				suggestedSeparate: null,
			},
		],
	},
];
const BRINGS: Record<string, string[]> = {
	"PROF01/api": ["ref-jsmith", "ref-pkumar", "ref-alee", "ref-team"],
	"PROF01/web": ["ref-admin", "ref-buildbot", "ref-mlopez", "ref-tnguyen", `ref-${LONG_NAME}`],
	"PROF01/docs": [],
};

/** What the browser asked for, and the decisions and approvals the fixture has recorded. */
interface Fixture {
	decisions: Map<string, PreflightDecision>;
	approvals: Map<EvidenceGroup, string>;
	launches: { repos: string[] }[];
	checks: number;
}

function preflight(fixture: Fixture, repos: string[], empty: boolean): IdentityPreflight {
	return {
		targetProfileId: "enterprise",
		host: "ghes.example",
		organization: "bitbucket-migration-test",
		groups: empty
			? []
			: GROUPS.map(({ group, identities }) => ({
					group,
					approvedBy: fixture.approvals.get(group) ?? null,
					identities: identities.map((identity) => ({
						...identity,
						decision: fixture.decisions.get(identity.ref) ?? null,
					})),
				})),
		repositories: repos.map((source) => ({ source, refs: empty ? [] : (BRINGS[source] ?? []) })),
		complete: true,
		sameDirectory: { enabled: false, revision: 0 },
	};
}

/** Answers the name check, approvals, decisions and the launch in the browser. */
async function serve(page: Page, options: { empty?: boolean } = {}): Promise<Fixture> {
	const fixture: Fixture = { decisions: new Map(), approvals: new Map(), launches: [], checks: 0 };
	await page.route("**/api/migrate/identity-preflight", (route) => {
		fixture.checks += 1;
		const { repos } = route.request().postDataJSON() as { repos: string[] };
		return route.fulfill({ json: preflight(fixture, repos, options.empty === true) });
	});
	await page.route("**/api/migrate/identity-preflight/approvals", (route) => {
		const { group } = route.request().postDataJSON() as { group: EvidenceGroup };
		fixture.approvals.set(group, "e2e-admin");
		const members = GROUPS.find((entry) => entry.group === group)?.identities ?? [];
		for (const { ref, proposedTarget } of members) {
			if (proposedTarget === null || fixture.decisions.has(ref)) continue;
			const separate = group === "service-reserved" || group === "deactivated";
			fixture.decisions.set(ref, {
				decision: separate ? "separate" : "map",
				target: proposedTarget,
				approvedBy: "e2e-admin",
			});
		}
		const decided = members.flatMap(({ ref }) => {
			const decision = fixture.decisions.get(ref);
			return decision ? [{ ref, decision }] : [];
		});
		return route.fulfill({ json: { group, approvedBy: "e2e-admin", decided } });
	});
	await page.route("**/api/migrate/identity-preflight/decisions", (route) => {
		const body = route.request().postDataJSON() as {
			sourceRef: string;
			decision: "map" | "separate";
			targetLogin: string;
		};
		if (body.decision === "separate" && body.targetLogin === "root")
			return route.fulfill({
				status: 400,
				json: { error: "root is reserved on GitHub. Choose another login to keep separate." },
			});
		const decision = { decision: body.decision, target: body.targetLogin, approvedBy: "e2e-admin" };
		fixture.decisions.set(body.sourceRef, decision);
		return route.fulfill({ json: { ref: body.sourceRef, decision } });
	});
	await page.route("**/api/migrate/batches", (route) => {
		if (route.request().method() !== "POST") return route.continue();
		fixture.launches.push(route.request().postDataJSON() as { repos: string[] });
		return route.fulfill({ status: 201, json: { id: "fixture-batch" } });
	});
	return fixture;
}

/** Walks the wizard from Bitbucket to the GHES destination and opens review for a batch. */
async function openReview(page: Page) {
	const hydrated = page.waitForRequest((request) => request.url().endsWith("/api/rate-limits"));
	await page.goto("/migrate/new");
	await hydrated;
	await page.getByText("Bitbucket Server", { exact: true }).click();
	await page.getByRole("button", { name: /GitHub Enterprise Server/ }).click();
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	await page.getByRole("button", { name: "Batch", exact: true }).click();
	await page.getByLabel(/Repository list/).fill(REPOSITORIES.join("\n"));
	await page.getByRole("button", { name: "Continue to source access" }).click();
	await page.getByRole("button", { name: "Continue to target" }).click();
	await page.getByRole("button", { name: "Continue to options" }).click();
	await page.getByRole("button", { name: "Continue to readiness" }).click();
}

function names(page: Page) {
	return page.getByRole("region", { name: /already exists? on ghes\.example/ });
}

async function expectFits(page: Page) {
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

function shooter(page: Page, info: TestInfo, width: number, height: number) {
	return (name: string) =>
		page.screenshot({
			path: info.outputPath(`ghes-names-${name}-${width}x${height}.png`),
			fullPage: true,
		});
}

function watchBrowser(page: Page): string[] {
	const problems: string[] = [];
	page.on("console", (message) => {
		if (message.type() === "error" || message.type() === "warning")
			problems.push(`${message.type()}: ${message.text()}`);
	});
	page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
	return problems;
}

test("shows no names section when nothing the repositories bring exists on GHES", async ({ page }, info) => {
	const problems = watchBrowser(page);
	for (const [width, height] of SIZES) {
		await page.setViewportSize({ width, height });
		const fixture = await serve(page, { empty: true });
		await openReview(page);
		await expect(page.getByRole("heading", { name: "Ready to launch" })).toBeVisible();
		await expect(page.getByText("All checks passed", { exact: true })).toBeVisible();
		expect(fixture.checks).toBe(1);
		// The section is absent, and the launch keeps its usual wording with nothing waiting.
		await expect(page.getByText(/already exists? on/)).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
		const launch = page.getByRole("button", { name: "Start batch migration", exact: true });
		await expect(launch).toBeEnabled();
		await expect(page.getByText(/wait for|Decide \d+ names?/)).toHaveCount(0);
		await expectFits(page);
		await shooter(page, info, width, height)("none");
		await page.unrouteAll({ behavior: "wait" });
	}
	expect(problems).toEqual([]);
});

test("lists evidence groups awaiting approval and review rows with missing evidence", async ({ page }, info) => {
	const problems = watchBrowser(page);
	for (const [width, height] of SIZES) {
		await page.setViewportSize({ width, height });
		await serve(page);
		await openReview(page);
		const shot = shooter(page, info, width, height);
		const section = names(page);
		await expect(section.getByRole("heading", { name: "9 names already exist on ghes.example" })).toBeVisible();
		await expect(
			section.getByText("User decisions apply to this GHES instance. Team decisions apply to bitbucket-migration-test.", { exact: true }),
		).toBeVisible();
		await expect(section.getByRole("link", { name: "Export CSV" })).toHaveAttribute(
			"href",
			"/mannequins/export?target=enterprise&org=bitbucket-migration-test&sourceKind=ghe-migrator%3Abitbucket-server",
		);
		await expect(section.getByRole("link", { name: "Import CSV" })).toHaveAttribute(
			"href",
			"/mannequins?target=enterprise&org=bitbucket-migration-test",
		);

		// One plain row per group: name, count, proposed decision, and its approval.
		for (const [label, count, proposal] of [
			["Service and reserved accounts", 2, "Keep separate"],
			["Deactivated in the source", 1, "Keep separate"],
			["Same login and same email", 2, "Map"],
			["Teams in the organization", 1, "Merge"],
		] as const) {
			const row = section.getByRole("listitem").filter({ has: page.getByRole("button", { name: label, exact: true }) });
			await expect(row.locator(".group-count")).toHaveText(`${count} in ${label}`);
			await expect(row.getByText(proposal, { exact: true })).toBeVisible();
			await expect(row.getByRole("button", { name: `Approve ${label}` })).toBeEnabled();
		}
		// Needs review proposes nothing, so it has no approval to give.
		await expect(section.getByText("None: decide each", { exact: true })).toBeVisible();
		await expect(section.getByRole("button", { name: "Approve Needs review" })).toHaveCount(0);
		await expect(section.getByText(/conflict|rename/i)).toHaveCount(0);
		await expect(section.getByText(/\b(left|former)\b/i)).toHaveCount(0);

		// Nothing is decided, so only the repository that brings no names may launch.
		await expect(page.getByRole("heading", { name: "Ready to launch 1 of 3" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Launch 1 repository", exact: true })).toBeEnabled();
		await expect(page.getByText("2 wait for 9 undecided names", { exact: true })).toBeVisible();
		await expectFits(page);
		await shot("groups-awaiting");

		// Opening a group lists its identities with the evidence from both sides.
		await section.getByRole("button", { name: "Service and reserved accounts", exact: true }).click();
		await expect(section.getByText("Reserved login on GitHub", { exact: true })).toBeVisible();
		await expect(section.getByText("Bot or service account in Bitbucket", { exact: true })).toBeVisible();
		await expect(section.getByText("Keep separate: @admin-bitbucket", { exact: true })).toBeVisible();
		await section.getByRole("button", { name: "Teams in the organization", exact: true }).click();
		await expect(
			section.getByText("Members of this team get access to the imported repositories.", { exact: true }),
		).toBeVisible();
		await expect(section.getByText("Merge: project_admin_access", { exact: true })).toBeVisible();
		await expectFits(page);
		await shot("groups-open");

		// Review rows: both emails, or the field the source did not report, and two choices with neither chosen.
		const review = section.getByRole("list", { name: "Names that need review" });
		await expect(review.getByRole("listitem")).toHaveCount(3);
		await expect(review.getByText("m.lopez@corp.example against mlopez@contractor.example", { exact: true })).toBeVisible();
		await expect(review.getByText("Active state not reported by Bitbucket Data Center", { exact: true })).toBeVisible();
		await expect(review.getByText("No email in Bitbucket Data Center", { exact: true })).toHaveCount(2);
		await expect(review.getByRole("radio")).toHaveCount(6);
		for (const radio of await review.getByRole("radio").all()) await expect(radio).not.toBeChecked();
		await expect(review.getByRole("textbox")).toHaveCount(0);
		const longRow = await review.getByText(LONG_NAME, { exact: true }).boundingBox();
		if (!longRow) throw new Error("Missing long name row");
		expect(longRow.x + longRow.width).toBeLessThanOrEqual(width);
		await review.scrollIntoViewIfNeeded();
		await expectFits(page);
		await shot("needs-review");
		await page.unrouteAll({ behavior: "wait" });
	}
	expect(problems).toEqual([]);
});

test("approves groups, decides review rows from the keyboard and launches the ready repositories", async ({ page }, info) => {
	const problems = watchBrowser(page);
	for (const [width, height] of SIZES) {
		await page.setViewportSize({ width, height });
		const fixture = await serve(page);
		await openReview(page);
		const shot = shooter(page, info, width, height);
		const section = names(page);
		const review = section.getByRole("list", { name: "Names that need review" });

		// Approving a group is one recorded decision: its row then names who approved it.
		for (const label of ["Deactivated in the source", "Same login and same email"]) {
			const approve = section.getByRole("button", { name: `Approve ${label}` });
			await approve.focus();
			await page.keyboard.press("Enter");
			await expect(approve).toHaveCount(0);
		}
		await section.getByRole("button", { name: "Approve Teams in the organization" }).click();
		await expect(section.getByText("Approved by e2e-admin", { exact: true })).toHaveCount(3);
		// api's names are all decided now; web still brings undecided ones.
		await expect(page.getByRole("button", { name: "Launch 2 repositories", exact: true })).toBeEnabled();
		await expect(page.getByText("1 waits for 5 undecided names", { exact: true })).toBeVisible();

		// An approved group's member shows its decision and who approved, and can be overridden.
		await section.getByRole("button", { name: "Same login and same email", exact: true }).click();
		await expect(section.getByText("Mapped to the existing user", { exact: true })).toHaveCount(2);
		await section.getByRole("button", { name: "Override jsmith" }).click();
		const override = section.getByRole("form", { name: "Decide jsmith" });
		await expect(override.getByRole("radio", { name: "Map to" })).toBeChecked();
		await override.getByRole("radio", { name: "Keep separate" }).check({ force: true });
		await expect(override.getByLabel("New login")).toHaveValue("jsmith-bitbucket");
		await override.getByRole("button", { name: "Save decision" }).click();
		await expect(section.getByText("@jsmith-bitbucket", { exact: true })).toBeVisible();
		// Saving closes the editor and returns focus to the action that opened it.
		await expect(section.getByRole("button", { name: "Override jsmith" })).toBeFocused();
		await expect(section.getByText("Kept separate as a new suspended user", { exact: true })).toBeVisible();
		await section.getByRole("button", { name: "Same login and same email", exact: true }).click();
		await expectFits(page);
		await shot("partial-ready");

		// Partial launch: only the decided repositories start; the rest stay listed.
		await page.getByRole("button", { name: "Launch 2 repositories", exact: true }).click();
		await expect(page.getByRole("status").filter({ hasText: "Launched 2 repositories." })).toBeVisible();
		await expect(page.getByRole("link", { name: "Open the batch" })).toHaveAttribute(
			"href",
			"/migrate/batches/fixture-batch",
		);
		expect(fixture.launches).toMatchObject([{ repos: ["PROF01/api", "PROF01/docs"] }]);
		await expect(page).toHaveURL(/\/migrate\/new$/);
		await expect(page.getByRole("heading", { name: "Names need a decision" })).toBeVisible();
		const launch = page.getByRole("button", { name: "Start batch migration", exact: true });
		await expect(launch).toBeDisabled();
		await expect(page.getByText("Decide 5 names to launch", { exact: true })).toBeVisible();
		await expectFits(page);
		await shot("partial-launched");

		// A refused login keeps the row undecided and says why.
		const mlopez = review.getByRole("form", { name: "Decide mlopez" });
		await mlopez.getByRole("radio", { name: "Keep separate" }).check({ force: true });
		await mlopez.getByLabel("New login").fill("root");
		await mlopez.getByRole("button", { name: "Save decision" }).click();
		await expect(section.getByRole("alert")).toHaveText(
			"root is reserved on GitHub. Choose another login to keep separate.",
		);

		// Keyboard: arrows choose, Tab reaches the login, Enter saves.
		await mlopez.getByRole("radio", { name: "Keep separate" }).focus();
		await page.keyboard.press("ArrowLeft");
		await expect(mlopez.getByRole("radio", { name: "Map to" })).toBeChecked();
		await page.keyboard.press("Tab");
		await expect(mlopez.getByLabel("Existing GHES username")).toBeFocused();
		await expect(mlopez.getByLabel("Existing GHES username")).toHaveValue("mlopez");
		await page.keyboard.press("Enter");
		await expect(section.getByRole("alert")).toHaveCount(0);
		await expect(section.getByText("@mlopez", { exact: true })).toBeVisible();

		for (const name of ["tnguyen", LONG_NAME]) {
			const row = review.getByRole("form", { name: `Decide ${name}` });
			await row.getByRole("radio", { name: "Keep separate" }).check({ force: true });
			await row.getByRole("button", { name: "Save decision" }).click();
			await expect(row).toHaveCount(0);
		}
		await section.getByRole("button", { name: "Approve Service and reserved accounts" }).click();

		// All decided: every group approved, nothing waits, and the usual launch returns.
		await expect(section.getByRole("button", { name: /^Approve / })).toHaveCount(0);
		await expect(section.getByText("Approved by e2e-admin", { exact: true })).toHaveCount(7);
		await expect(review.getByRole("radio")).toHaveCount(0);
		await expect(page.getByRole("heading", { name: "Ready to launch" })).toBeVisible();
		await expect(launch).toBeEnabled();
		await expect(page.getByText(/wait for|Decide \d+ names?/)).toHaveCount(0);
		await expectFits(page);
		await shot("all-decided");
		await launch.click();
		await expect(page).toHaveURL(/\/migrate\/batches\/fixture-batch$/);
		expect(fixture.launches[1]).toMatchObject({ repos: ["PROF01/web"] });
		await page.unrouteAll({ behavior: "wait" });
	}
	// The browser logs the one refused decision per size; nothing else is reported.
	expect(problems).toEqual(
		SIZES.map(() => "error: Failed to load resource: the server responded with a status of 400 (Bad Request)"),
	);
});

test("a name check that cannot run is shown and can be tried again", async ({ page }, info) => {
	await page.setViewportSize({ width: 390, height: 844 });
	let attempts = 0;
	await page.route("**/api/migrate/identity-preflight", (route) => {
		attempts += 1;
		return attempts === 1
			? route.fulfill({ status: 502, json: { error: "GHES user export listed no users" } })
			: route.fulfill({
					json: {
						targetProfileId: "enterprise",
						host: "ghes.example",
						organization: "bitbucket-migration-test",
						groups: [],
						repositories: REPOSITORIES.map((source) => ({ source, refs: [] })),
						complete: true,
						sameDirectory: { enabled: false, revision: 0 },
					},
				});
	});
	await openReview(page);
	await expect(page.getByRole("alert")).toHaveText(
		"Could not check names on ghes.example: GHES user export listed no users",
	);
	// The import still stops on any undecided name, so the launch is not blocked.
	await expect(page.getByRole("button", { name: "Start batch migration", exact: true })).toBeEnabled();
	await expect(
		page.getByText("Names on ghes.example were not checked. The import stops if a name needs a decision.", { exact: true }),
	).toBeVisible();
	await expectFits(page);
	await page.screenshot({ path: info.outputPath("ghes-names-check-failed-390x844.png"), fullPage: true });
	await page.getByRole("button", { name: "Check again" }).click();
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "Ready to launch" })).toBeVisible();
});

// Same directory was turned off on Mappings while this review stayed open. The
// server refuses the approval; the review says so, and checking again shows the
// names as the statement in force groups them. With the statement off the group
// lists only people decided earlier, and offers no approval.
test("a same-directory approval is refused once the statement changed, and checking again regroups", async ({ page }, info) => {
	const problems = watchBrowser(page);
	const REFUSED = "Same directory changed for ghes.example. Check the names again.";
	const mlopez = user("mlopez", ["m.lopez@corp.example against mlopez@contractor.example"]);
	const decided = user("pkumar", ["p.kumar@corp.example against pkumar@contractor.example"], {
		proposedTarget: "pkumar",
		decision: { decision: "map", target: "pkumar", approvedBy: "e2e-admin" },
	});
	for (const [width, height] of SIZES) {
		await page.setViewportSize({ width, height });
		let checks = 0;
		const approvals: Record<string, unknown>[] = [];
		await page.route("**/api/migrate/identity-preflight", (route) => {
			checks += 1;
			const first = checks === 1;
			const preflight: IdentityPreflight = {
				targetProfileId: "enterprise",
				host: "ghes.example",
				organization: "bitbucket-migration-test",
				groups: first
					? [
							{
								group: "same-directory",
								approvedBy: null,
								identities: [decided, { ...mlopez, proposedTarget: "mlopez" }],
							},
						]
					: [
							{ group: "same-directory", approvedBy: null, identities: [decided] },
							{ group: "needs-review", approvedBy: null, identities: [mlopez] },
						],
				repositories: REPOSITORIES.map((source) => ({
					source,
					refs: source === "PROF01/web" ? [decided.ref, mlopez.ref] : [],
				})),
				complete: true,
				sameDirectory: { enabled: first, revision: first ? 1 : 2 },
			};
			return route.fulfill({ json: preflight });
		});
		await page.route("**/api/migrate/identity-preflight/approvals", (route) => {
			approvals.push(route.request().postDataJSON() as Record<string, unknown>);
			return route.fulfill({ status: 409, json: { error: REFUSED } });
		});
		await openReview(page);
		const section = names(page);
		const approve = section.getByRole("button", { name: "Approve Same directory" });
		await approve.focus();
		await page.keyboard.press("Enter");

		// The approval names the statement this check saw; refused, it approves and decides nothing.
		await expect(section.getByRole("alert")).toHaveText(REFUSED);
		expect(approvals).toEqual([
			{
				targetProfileId: "enterprise",
				targetOrg: "bitbucket-migration-test",
				group: "same-directory",
				sameDirectoryRevision: 1,
			},
		]);
		await expect(approve).toBeEnabled();
		await expect(section.getByText("Approved by e2e-admin", { exact: true })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Launch 2 repositories", exact: true })).toBeEnabled();
		await expect(page.getByText("1 waits for 1 undecided name", { exact: true })).toBeVisible();
		await expectFits(page);
		await shooter(page, info, width, height)("approval-refused");

		await section.getByRole("button", { name: "Check again" }).click();
		await expect(section.getByRole("alert")).toHaveCount(0);
		// The statement is off: the group keeps the person decided under it and offers no approval.
		const group = section.getByRole("button", { name: "Same directory", exact: true });
		await expect(group).toBeVisible();
		await expect(section.getByRole("button", { name: /^Approve/ })).toHaveCount(0);
		await group.click();
		await expect(section.getByText("Approved by e2e-admin", { exact: true })).toBeVisible();
		const review = section.getByRole("list", { name: "Names that need review" });
		await expect(review.getByText("mlopez", { exact: true })).toBeVisible();
		await expectFits(page);
		await expect(page.getByText("1 waits for 1 undecided name", { exact: true })).toBeVisible();
		await shooter(page, info, width, height)("approval-regrouped");
		await page.unrouteAll({ behavior: "wait" });
	}
	// The browser logs the one refused approval per size; nothing else is reported.
	expect(problems).toEqual(
		SIZES.map(() => "error: Failed to load resource: the server responded with a status of 409 (Conflict)"),
	);
});
