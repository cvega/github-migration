import { describe, expect, test } from "bun:test";
import type { Migration, MigrationEvent, Progress, Snapshot } from "$lib/migrate/types";

const runes = globalThis as unknown as {
  $state: (<Value>(value: Value) => Value) & { raw?: <Value>(value: Value) => Value };
};
runes.$state = Object.assign(<Value>(value: Value) => value, {
  raw: <Value>(value: Value) => value,
});
const { MigrationDetailController } = await import("./detail.svelte");

function migration(overrides: Partial<Migration> = {}): Migration {
  return {
    id: "migration-1",
    batchId: null,
    githubMigrationId: "RM_kgDOA",
    sourceProvider: "github",
    sourceApiUrl: "https://api.github.com",
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com",
    sourceOrg: "acme",
    sourceRepo: "widgets",
    targetOrg: "acme-cloud",
    targetRepo: "widgets",
    state: "running",
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: "2026-08-17T12:00:00.000Z",
    completedAt: null,
    elapsedSeconds: null,
    authMode: null,
    requestOptions: null,
    ...overrides,
  };
}

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    timestamp: "",
    migrationState: "IN_PROGRESS",
    failureReason: "",
    migrationLogUrl: "",
    warningsCount: 0,
    repoExists: true,
    countsAuthoritative: false,
    repoSize: 0,
    commits: 10,
    branches: 2,
    tags: 1,
    issues: 3,
    pullRequests: 4,
    releases: 5,
    phase: "IMPORTING_GIT",
    elapsed: 30,
    ...overrides,
  };
}

function progress(current: Partial<Snapshot> = {}): Progress {
  return {
    current: snapshot(current),
    previous: null,
    deltaCommits: 0,
    deltaBranches: 0,
    deltaTags: 0,
    deltaIssues: 0,
    deltaPRs: 0,
    deltaReleases: 0,
    deltaSize: 0,
    commitsPerMin: 0,
    issuesPerMin: 0,
  };
}

const counts = { commits: 1, branches: 1, tags: 0, issues: 2, pullRequests: 0, releases: 0 };

function step(id: number, executorPhase?: string, phase: MigrationEvent["phase"] = null) {
  return {
    id,
    migrationId: "migration-1",
    eventType: "step",
    phase,
    payload: { message: `step ${id}`, executorPhase },
    createdAt: "2026-08-17T12:00:01.000Z",
  } as MigrationEvent;
}

function event(id: number, eventType: MigrationEvent["eventType"], payload: unknown) {
  return {
    id,
    migrationId: "migration-1",
    eventType,
    phase: null,
    payload,
    createdAt: "2026-08-17T12:00:01.000Z",
  } as MigrationEvent;
}

type Data = Record<string, unknown> & { migration: Migration; events: MigrationEvent[] };

function pageData(overrides: Partial<Data> = {}): Data {
  return {
    scoped: false,
    manualReview: false,
    blockers: [],
    canCancel: true,
    canRestart: true,
    migration: migration(),
    events: [],
    eventCursor: 0,
    ...overrides,
  };
}

interface FakeStream {
  migrationId: string;
  after?: number;
  events: MigrationEvent[];
  destroyed: boolean;
  destroy(): void;
}

function detailFixture(
  data: Data = pageData(),
  responder: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
    Response.json(data.migration),
) {
  const state = { data, form: null as unknown };
  const streams: FakeStream[] = [];
  const intervals = new Map<number, () => void>();
  const timeouts: Array<() => void> = [];
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const clipboard: string[] = [];
  let nextInterval = 0;
  let invalidations = 0;
  let listRefreshes = 0;
  let scopedWatches = 0;
  const controller = new MigrationDetailController({
    getData: () => state.data as never,
    getForm: () => state.form as never,
    getCredentialSettings: () => ({
      sourceAuth: { mode: "github-app" },
      targetAuth: { hasEnvPat: true },
    }),
    invalidateAll: async () => {
      invalidations += 1;
    },
    watchScopedPage: () => {
      scopedWatches += 1;
      return () => {};
    },
    fetch: (async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      return responder(url, init);
    }) as unknown as typeof fetch,
    refreshMigrationList: async () => {
      listRefreshes += 1;
      return true;
    },
    openEventStream: (migrationId, after) => {
      const stream: FakeStream = {
        migrationId,
        after,
        events: [],
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      streams.push(stream);
      return stream;
    },
    writeClipboard: async (text) => {
      if (text === "fail") throw new Error("denied");
      clipboard.push(text);
    },
    timers: {
      setInterval: (callback) => {
        nextInterval += 1;
        intervals.set(nextInterval, callback);
        return nextInterval as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: (handle) => {
        intervals.delete(handle as unknown as number);
      },
      setTimeout: (callback) => {
        timeouts.push(callback);
      },
    },
  });
  return {
    controller,
    state,
    streams,
    intervals,
    timeouts,
    requests,
    clipboard,
    counts: () => ({ invalidations, listRefreshes, scopedWatches }),
    async poll() {
      for (const callback of [...intervals.values()]) callback();
      await settle();
    },
  };
}

async function settle() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe("migration detail: following a migration", () => {
  test("replays recorded events into the log and pipeline", () => {
    const failure = event(4, "failure", {
      error: "boom",
      detail: { failureReason: "boom", logEntries: [] },
    });
    const { controller, streams, intervals } = detailFixture(
      pageData({
        migration: migration({ state: "failed" }),
        events: [step(1, undefined, "EXPORTING"), step(2, "archive_ready"), step(3), failure],
        eventCursor: 4,
      }),
    );
    const stop = controller.followMigration();
    expect(controller.eventLog).toHaveLength(4);
    expect(controller.currentPhase).toBe("EXPORTING");
    expect(controller.handoff).toEqual({ completed: "EXPORTING", operation: "step 2" });
    expect(controller.failureDetail?.failureReason).toBe("boom");
    expect(controller.failureView).toBe("detail");
    expect(streams).toHaveLength(0);
    expect(intervals.size).toBe(1);
    stop?.();
    expect(intervals.size).toBe(0);
  });

  test("maps executor handoffs and resets them on a new phase or restart", () => {
    const { controller, streams } = detailFixture();
    controller.followMigration();
    const stream = streams[0]!;
    expect(stream.after).toBe(0);
    stream.events = [step(1, "auditing")];
    controller.applyStreamedEvents();
    expect(controller.handoff).toEqual({ completed: "IMPORTING_METADATA", operation: "step 1" });
    stream.events = [...stream.events, step(2, "exporting")];
    controller.applyStreamedEvents();
    expect(controller.handoff?.operation).toBe("step 1");
    stream.events = [...stream.events, step(3, undefined, "IMPORTING_GIT")];
    controller.applyStreamedEvents();
    expect(controller.handoff).toBeNull();
    expect(controller.currentPhase).toBe("IMPORTING_GIT");

    stream.events = [
      ...stream.events,
      event(4, "snapshot", { progress: progress(), sourceCounts: counts }),
      step(5, "mapping"),
      event(6, "restart", { message: "", previousState: "failed" }),
    ];
    controller.applyStreamedEvents();
    expect(controller.handoff).toBeNull();
    expect(controller.currentPhase).toBe("PENDING_VALIDATION");
    expect(controller.latestProgress).toBeNull();
    expect(controller.sourceCounts).toBeNull();
    expect(controller.eventLog.map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("applies only events after the last one applied", () => {
    const { controller, streams } = detailFixture(
      pageData({ events: [step(1), step(2)], eventCursor: 2 }),
    );
    controller.followMigration();
    const stream = streams[0]!;
    controller.applyStreamedEvents();
    stream.events = [step(1), step(2)];
    controller.applyStreamedEvents();
    expect(controller.eventLog).toHaveLength(2);
    stream.events = [step(2), step(3), step(4)];
    controller.applyStreamedEvents();
    expect(controller.eventLog.map((entry) => entry.id)).toEqual([1, 2, 3, 4]);
    stream.events = [...stream.events, { ...step(5), id: undefined }];
    controller.applyStreamedEvents();
    expect(controller.eventLog).toHaveLength(4);
  });

  test("applies every streamed event when nothing was recorded yet", () => {
    const { controller, streams } = detailFixture(pageData({ eventCursor: 0 }));
    controller.followMigration();
    streams[0]!.events = [{ ...step(1), id: undefined }, step(2)];
    controller.applyStreamedEvents();
    expect(controller.eventLog).toHaveLength(2);
  });

  test("keeps at most a thousand events in the log", () => {
    const { controller, streams } = detailFixture();
    controller.followMigration();
    streams[0]!.events = Array.from({ length: 1005 }, (_, index) => step(index + 1));
    controller.applyStreamedEvents();
    expect(controller.eventLog).toHaveLength(1000);
    expect(controller.eventLog.at(-1)?.id).toBe(1005);
  });

  test("uses live counts once the importer reports them", () => {
    const { controller, streams } = detailFixture(
      pageData({ migration: migration({ sourceCounts: counts }) }),
    );
    controller.followMigration();
    expect(controller.progressSourceCounts).toEqual(counts);
    streams[0]!.events = [event(1, "snapshot", { progress: progress(), sourceCounts: null })];
    controller.applyStreamedEvents();
    expect(controller.displayTargetCounts).toBeNull();
    streams[0]!.events.push(
      event(2, "complete", {
        progress: progress({ countsAuthoritative: true }),
        sourceCounts: { ...counts, commits: 9 },
        elapsed: 5,
      }),
    );
    controller.applyStreamedEvents();
    expect(controller.displayTargetCounts).toEqual({
      commits: 10,
      branches: 2,
      tags: 1,
      issues: 3,
      pullRequests: 4,
      releases: 5,
    });
    expect(controller.progressSourceCounts?.commits).toBe(9);
  });

  test("does not stream or poll a scoped page, which polls through its grant check", () => {
    const { controller, streams, intervals, counts } = detailFixture(pageData({ scoped: true }));
    expect(controller.followMigration()).toBeUndefined();
    expect(streams).toHaveLength(0);
    expect(intervals.size).toBe(0);
    controller.mount();
    expect(counts().scopedWatches).toBe(1);
  });

  test("selects environment auth for the restart form on mount", () => {
    const { controller, counts } = detailFixture();
    controller.mount();
    expect(counts().scopedWatches).toBe(0);
    expect(controller.restartForm.state.sourceAuthMode).toBe("env-app");
    expect(controller.restartForm.state.targetAuthMode).toBe("env-pat");
  });
});

describe("migration detail: status polling", () => {
  test("replaces the migration with polled status and stops once inactive", async () => {
    const { controller, intervals, poll } = detailFixture(pageData(), () =>
      Response.json(migration({ state: "succeeded" })),
    );
    controller.followMigration();
    await poll();
    expect(controller.migration.state).toBe("succeeded");
    expect(intervals.size).toBe(0);
  });

  test("ignores a failed or superseded poll", async () => {
    let status = 500;
    const fixture = detailFixture(pageData(), () =>
      status === 500 ? new Response(null, { status }) : Response.json(migration({ id: "other" })),
    );
    fixture.controller.followMigration();
    await fixture.poll();
    expect(fixture.controller.migration.state).toBe("running");
    expect(fixture.intervals.size).toBe(1);
    status = 200;
    fixture.state.data = pageData({ migration: migration({ id: "migration-2" }) });
    await fixture.poll();
    expect(fixture.controller.migration.id).toBe("migration-2");
  });

  test("reloads page data for queued GHES work and a new review requirement", async () => {
    const queued = migration({ targetPlatform: "ghes", state: "queued" });
    const fixture = detailFixture(pageData({ migration: queued }));
    fixture.controller.followMigration();
    await fixture.poll();
    expect(fixture.counts().invalidations).toBe(1);
    expect(fixture.requests).toHaveLength(0);

    const running = migration({ targetPlatform: "ghes", state: "running" });
    const review = detailFixture(pageData({ migration: running }), () =>
      Response.json({ ...running, state: "reconciliation_required" }),
    );
    review.controller.followMigration();
    await review.poll();
    expect(review.counts().invalidations).toBe(1);
    expect(review.intervals.size).toBe(1);
  });
});

describe("migration detail: header and presentation", () => {
  test("offers the one action the state and grants allow", () => {
    const fixture = detailFixture();
    expect(fixture.controller.primaryAction).toBe("cancel");
    fixture.state.data = pageData({ canCancel: false });
    expect(fixture.controller.primaryAction).toBeNull();
    fixture.state.data = pageData({ migration: migration({ state: "reconciliation_required" }) });
    expect(fixture.controller.primaryAction).toBe("review");
    fixture.state.data = pageData({
      scoped: true,
      migration: migration({ state: "reconciliation_required" }),
    });
    expect(fixture.controller.primaryAction).toBeNull();
    fixture.state.data = pageData({ migration: migration({ state: "failed" }) });
    expect(fixture.controller.primaryAction).toBe("restart");
    fixture.state.data = pageData({ canRestart: false, migration: migration({ state: "failed" }) });
    expect(fixture.controller.primaryAction).toBeNull();
    fixture.state.data = pageData({
      manualReview: true,
      migration: migration({ state: "failed" }),
    });
    expect(fixture.controller.isRestartable).toBe(false);
  });

  test("explains what confirming the remote status leads to", () => {
    const fixture = detailFixture(pageData({ manualReview: true }));
    expect(fixture.controller.reconciliationOutcome).toContain("releases the appliance slot");
    fixture.state.data = pageData();
    expect(fixture.controller.reconciliationOutcome).toBe("Confirmation enables Restart.");
    fixture.state.data = pageData({
      migration: migration({ sourceProvider: "github", targetPlatform: "ghes" }),
    });
    expect(fixture.controller.reconciliationOutcome).toBe(
      "Restart remains unavailable for this route.",
    );
  });

  test("names the GHES review hold and its blockers", () => {
    const fixture = detailFixture(
      pageData({ migration: migration({ state: "queued" }), blockers: ["blocker-1"] }),
    );
    expect(fixture.controller.waitingForReview).toBe(true);
    expect(fixture.controller.reviewBlockers).toEqual(["blocker-1"]);
    fixture.state.data = pageData({
      migration: migration({ state: "queued" }),
      blockers: undefined,
      waitingForReview: true,
    });
    expect(fixture.controller.waitingForReview).toBe(true);
    expect(fixture.controller.reviewBlockers).toEqual([]);
    fixture.state.data = pageData({ migration: migration({ state: "queued" }) });
    expect(fixture.controller.waitingForReview).toBe(false);
  });

  test("describes the migration's identity, state and links", () => {
    const fixture = detailFixture(
      pageData({ migration: migration({ requestOptions: JSON.stringify({ noSslVerify: true }) }) }),
    );
    const { controller } = fixture;
    expect(controller.cancelPhrase).toBe("acme/widgets");
    expect(controller.reconciliationPhrase).toBe("acme-cloud/widgets");
    expect(controller.savedInsecureSourceTls).toBe(true);
    expect(controller.stateMeta).toMatchObject({ label: "Running", pulse: true });
    expect(controller.sourceRepoUrl).toBe("https://github.com/acme/widgets");
    expect(controller.targetRepoUrl).toBe("https://github.com/acme-cloud/widgets");
    expect(controller.sourcePlatform.label).toBeString();
    expect(controller.targetPlatform.label).toBeString();
    expect(controller.eventLogEmptyText).toBe("Waiting for events...");
    expect(controller.eventLogDownloadLabel).toBe("Download full event log");
    expect(controller.envAuth).toEqual({
      sourceEnvApp: true,
      sourceEnvPat: false,
      targetEnvApp: false,
      targetEnvPat: true,
    });
    expect(controller.allowCredentialOverride).toBe(true);
    expect(controller.displayedPhase).toBe("PENDING_VALIDATION");

    fixture.state.data = pageData({ scoped: true, migration: migration({ state: "cancelled" }) });
    expect(controller.eventLogEmptyText).toBe("No events recorded");
    expect(controller.eventLogDownloadLabel).toBe("Download recent event log");
    expect(controller.failureView).toBeNull();
  });

  test("shows recorded completion counts or counts fetched on demand", () => {
    const succeeded = migration({ state: "succeeded" });
    const fixture = detailFixture(pageData({ migration: succeeded }));
    const { controller } = fixture;
    expect(controller.displayedPhase).toBe("SUCCEEDED");
    expect(controller.pipelineHandoff).toBeNull();
    expect(controller.completionResources).toEqual([]);
    fixture.state.form = { countsError: "Could not fetch target resource counts: offline" };
    expect(controller.countsError).toContain("offline");
    fixture.state.form = {
      currentTarget: { id: "other", observedAt: "now", counts },
    };
    expect(controller.currentTarget).toBeNull();
    fixture.state.form = {
      currentTarget: { id: "migration-1", observedAt: "now", counts },
    };
    expect(controller.footerCounts).toEqual(counts);
    expect(controller.completionResources.map(([label, count]) => [label, count])).toEqual([
      ["Commits", 1],
      ["Branches", 1],
      ["Tags", 0],
      ["Issues", 2],
      ["Pull requests", 0],
      ["Releases", 0],
    ]);
    fixture.state.data = pageData({ migration: { ...succeeded, targetCounts: counts } });
    fixture.state.form = null;
    expect(controller.displayTargetCounts).toEqual(counts);
  });

  test("shows a recorded failure reason without importer detail", () => {
    const { controller } = detailFixture(
      pageData({ migration: migration({ state: "failed", failureReason: "Recorded" }) }),
    );
    expect(controller.failureView).toBe("recorded");
  });

  test("names the users and teams a GHES import stopped for", () => {
    const ghes = migration({
      state: "failed",
      sourceProvider: "bitbucket-server",
      targetProfileId: "ghes",
      targetPlatform: "ghes",
      targetApiUrl: "https://ghes.example/api/v3",
      targetOrg: "bitbucket-migration-test",
      failureReason: "2 decisions needed",
    });
    const stop = event(2, "step", {
      message: "Names already exist on GHES without a decision",
      executorPhase: "mapping",
      identityDecisions: {
        count: 3,
        names: [
          { kind: "user", name: "jsmith" },
          { kind: "team", name: "project_admin_access" },
          { kind: "user", name: "admin", reserved: true },
        ],
      },
    });
    const { controller, state } = detailFixture(
      pageData({ migration: ghes, events: [step(1), stop] }),
    );
    controller.followMigration();
    expect(controller.decisionsNeeded?.count).toBe(3);
    expect(controller.statusLabel).toBe("Failed: 3 decisions needed");
    expect(controller.decisionLines).toEqual([
      "jsmith already exists on ghes.example.",
      "project_admin_access already exists in bitbucket-migration-test.",
      "admin is reserved on ghes.example.",
    ]);
    expect(controller.mappingsUrl).toBe("/mannequins?target=ghes&org=bitbucket-migration-test");
    expect(controller.failureView).toBeNull();
    expect(controller.primaryAction).toBe("restart");

    const single = event(2, "step", {
      message: "Names already exist on GHES without a decision",
      identityDecisions: { count: 1, names: [{ kind: "user", name: "jsmith" }] },
    });
    state.data = pageData({ migration: ghes, events: [single] });
    controller.followMigration();
    expect(controller.statusLabel).toBe("Failed: 1 decision needed");

    // A later attempt, another state, or a scoped page shows the ordinary failure.
    state.data = pageData({
      migration: ghes,
      events: [stop, event(3, "restart", { message: "Restarted", previousState: "failed" })],
    });
    controller.followMigration();
    expect(controller.decisionsNeeded).toBeNull();
    expect(controller.statusLabel).toBe("Failed");
    expect(controller.decisionLines).toEqual([]);
    expect(controller.failureView).toBe("recorded");
    state.data = pageData({ migration: { ...ghes, state: "running" }, events: [stop] });
    controller.followMigration();
    expect(controller.decisionsNeeded).toBeNull();
    state.data = pageData({ migration: ghes, events: [stop], scoped: true });
    controller.followMigration();
    expect(controller.decisionsNeeded).toBeNull();
  });

  test("tracks the count-refresh form submission", async () => {
    const { controller } = detailFixture();
    const after = controller.enhanceCountsRefresh({} as never) as (input: {
      update(): Promise<void>;
    }) => Promise<void>;
    expect(controller.countsSubmitting).toBe(true);
    await expect(
      after({
        update: async () => {
          throw new Error("action failed");
        },
      }),
    ).rejects.toThrow("action failed");
    expect(controller.countsSubmitting).toBe(false);
  });

  test("copies the GitHub migration ID and flashes the confirmation", async () => {
    const fixture = detailFixture();
    await fixture.controller.copyMigrationId();
    expect(fixture.clipboard).toEqual(["RM_kgDOA"]);
    expect(fixture.controller.copiedId).toBe(true);
    fixture.timeouts[0]?.();
    expect(fixture.controller.copiedId).toBe(false);

    fixture.state.data = pageData({ migration: migration({ githubMigrationId: "fail" }) });
    await fixture.controller.copyMigrationId();
    expect(fixture.controller.copiedId).toBe(false);
    fixture.state.data = pageData({ migration: migration({ githubMigrationId: null }) });
    await fixture.controller.copyMigrationId();
    expect(fixture.clipboard).toHaveLength(1);
  });
});

describe("migration detail: cancel", () => {
  test("cancels, refreshes the migration and closes the dialog", async () => {
    const fixture = detailFixture(pageData(), (_url, init) =>
      init?.method === "DELETE"
        ? Response.json({ ok: true })
        : Response.json(migration({ state: "cancelling" })),
    );
    fixture.controller.cancel.show();
    await fixture.controller.confirmCancel();
    expect(fixture.requests.map(({ url, init }) => [init?.method ?? "GET", url])).toEqual([
      ["DELETE", "/api/migrate/migration-1"],
      ["GET", "/api/migrate/migration-1"],
    ]);
    expect(fixture.controller.migration.state).toBe("cancelling");
    expect(fixture.controller.cancel.open).toBe(false);
    expect(fixture.controller.cancel.error).toBe("");
    expect(fixture.counts().listRefreshes).toBe(1);
  });

  test("reloads a scoped page after cancelling", async () => {
    const fixture = detailFixture(pageData({ scoped: true }), () => Response.json({ ok: true }));
    fixture.controller.cancel.show();
    await fixture.controller.confirmCancel();
    expect(fixture.counts()).toMatchObject({ invalidations: 1, listRefreshes: 0 });
    expect(fixture.controller.cancel.open).toBe(false);
  });

  test("keeps the dialog open with the reason cancellation failed", async () => {
    let response = () => Response.json({ error: "Migration already finished" }, { status: 409 });
    const fixture = detailFixture(pageData(), () => response());
    fixture.controller.cancel.show();
    await fixture.controller.confirmCancel();
    expect(fixture.controller.cancel.error).toBe("Migration already finished");
    response = () => new Response("", { status: 500 });
    await fixture.controller.confirmCancel();
    expect(fixture.controller.cancel.error).toBe("Failed to cancel migration: HTTP 500");
    expect(fixture.controller.cancel.open).toBe(true);
    expect(fixture.controller.cancel.submitting).toBe(false);
  });

  test("reports a cancellation whose follow-up refresh failed", async () => {
    const fixture = detailFixture(pageData(), (_url, init) =>
      init?.method === "DELETE" ? Response.json({ ok: true }) : new Response("", { status: 503 }),
    );
    fixture.controller.cancel.show();
    await fixture.controller.confirmCancel();
    expect(fixture.controller.cancel.error).toBe(
      "Cancellation was accepted, but migration state could not be refreshed",
    );
    expect(fixture.controller.cancel.open).toBe(true);
  });

  test("shows a network failure's message", async () => {
    const fixture = detailFixture(pageData(), () => {
      throw new TypeError("Failed to fetch");
    });
    await fixture.controller.confirmCancel();
    expect(fixture.controller.cancel.error).toBe("Failed to fetch");
  });
});

describe("migration detail: remote status review", () => {
  test("confirms the target phrase, resumes the log and closes", async () => {
    const reviewed = migration({ state: "failed" });
    const fixture = detailFixture(
      pageData({
        migration: migration({ state: "reconciliation_required" }),
        events: [step(7)],
        eventCursor: 7,
      }),
      () => Response.json(reviewed),
    );
    fixture.controller.followMigration();
    fixture.controller.reconciliation.show();
    await fixture.controller.confirmReconciliation();
    const request = fixture.requests[0]!;
    expect(request.url).toBe("/api/migrate/migration-1/confirm-restart");
    expect(JSON.parse(String(request.init?.body))).toEqual({ confirmation: "acme-cloud/widgets" });
    expect(fixture.controller.migration.state).toBe("failed");
    expect(fixture.controller.reconciliation.open).toBe(false);
    expect(fixture.streams.at(-1)).toMatchObject({ migrationId: "migration-1", after: 7 });
    expect(fixture.counts().listRefreshes).toBe(1);
  });

  test("keeps the dialog open with the server's reason", async () => {
    const fixture = detailFixture(pageData(), () =>
      Response.json({ error: "Migration changed. Check the destination again." }, { status: 409 }),
    );
    fixture.controller.reconciliation.show();
    await fixture.controller.confirmReconciliation();
    expect(fixture.controller.reconciliation.error).toBe(
      "Migration changed. Check the destination again.",
    );
    expect(fixture.controller.reconciliation.open).toBe(true);
  });

  test("names a non-Error failure as a failed status review", async () => {
    const fixture = detailFixture(pageData(), () => {
      throw "offline";
    });
    await fixture.controller.confirmReconciliation();
    expect(fixture.controller.reconciliation.error).toBe("Status review failed");
  });
});

describe("migration detail: restart", () => {
  test("opens a fresh restart form", () => {
    const { controller } = detailFixture();
    controller.restart.error = "Earlier failure";
    controller.restartForm.state.sourceToken = "typed";
    controller.openRestart();
    expect(controller.restart.open).toBe(true);
    expect(controller.restart.error).toBe("");
    expect(controller.restartForm.state.sourceToken).toBe("");
    expect(controller.restartForm.state.useSavedOptions).toBe(true);
  });

  test("restarts with the form payload and follows the new attempt", async () => {
    const restarted = migration({ state: "pending" });
    const fixture = detailFixture(
      pageData({ migration: migration({ state: "failed" }), events: [step(3)], eventCursor: 3 }),
      () => Response.json(restarted),
    );
    fixture.controller.followMigration();
    fixture.controller.openRestart();
    let prevented = false;
    await fixture.controller.submitRestart({
      preventDefault: () => {
        prevented = true;
      },
    } as SubmitEvent);
    expect(prevented).toBe(true);
    const request = fixture.requests[0]!;
    expect(request.url).toBe("/api/migrate/migration-1/restart");
    expect(JSON.parse(String(request.init?.body))).toEqual({});
    expect(fixture.controller.migration.state).toBe("pending");
    expect(fixture.controller.restart.open).toBe(false);
    expect(fixture.controller.currentPhase).toBe("PENDING_VALIDATION");
    expect(fixture.streams.at(-1)?.after).toBe(3);
    expect(fixture.intervals.size).toBe(1);
    expect(fixture.counts().listRefreshes).toBe(1);
  });

  test("restarts a scoped migration with server credentials and reloads", async () => {
    const fixture = detailFixture(pageData({ scoped: true }), () => Response.json({}));
    fixture.controller.restartForm.state.sourceToken = "ignored";
    fixture.controller.restart.show();
    await fixture.controller.submitRestart();
    expect(JSON.parse(String(fixture.requests[0]?.init?.body))).toEqual({});
    expect(fixture.controller.restart.open).toBe(false);
    expect(fixture.counts().invalidations).toBe(1);
  });

  test("keeps the form open with the reason a restart failed", async () => {
    let response = () => Response.json({ error: "Restart refused" }, { status: 422 });
    const fixture = detailFixture(pageData(), () => response());
    fixture.controller.restart.show();
    await fixture.controller.submitRestart();
    expect(fixture.controller.restart.error).toBe("Restart refused");
    response = () => new Response("<html>", { status: 502 });
    await fixture.controller.submitRestart();
    expect(fixture.controller.restart.error).toBe("HTTP 502");
    expect(fixture.controller.restart.open).toBe(true);
  });

  test("names a non-Error failure as a failed restart request", async () => {
    const fixture = detailFixture(pageData(), () => {
      throw "offline";
    });
    await fixture.controller.submitRestart();
    expect(fixture.controller.restart.error).toBe("Restart request failed");
  });
});
