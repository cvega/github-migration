import { describe, expect, test } from "bun:test";
import type { Migration, MigrationEvent } from "$lib/migrate/types";

const runes = globalThis as unknown as {
  $state: (<Value>(value: Value) => Value) & { raw?: <Value>(value: Value) => Value };
};
runes.$state = Object.assign(<Value>(value: Value) => value, {
  raw: <Value>(value: Value) => value,
});
const { BatchDetailController } = await import("./batch.svelte");

function batch(overrides: Record<string, unknown> = {}) {
  return {
    id: "batch-1",
    sourceProvider: "gitlab",
    sourceApiUrl: "https://gitlab.example/api/v4",
    targetPlatform: "ghes",
    mixedRoute: false,
    startedAt: "2026-08-17T12:00:00.000Z",
    totalCount: 8,
    queuedCount: 0,
    pendingCount: 0,
    runningCount: 0,
    cancellingCount: 0,
    succeededCount: 0,
    failedCount: 0,
    cancelledCount: 0,
    reconciliationRequiredCount: 0,
    ...overrides,
  };
}

function row(id: string, state: Migration["state"]) {
  return { id, state } as Migration;
}

function pageData(overrides: Record<string, unknown> = {}) {
  return {
    scoped: false,
    batch: batch(),
    restartableCount: 1,
    savedInsecureSourceTls: false,
    sourceProvider: "gitlab",
    migrations: { data: [], total: 0, page: 1, totalPages: 1, limit: 25 },
    ...overrides,
  };
}

function snapshotEvent(migrationId: string, commits: number) {
  return {
    id: commits,
    migrationId,
    eventType: "snapshot",
    phase: "IMPORTING_GIT",
    payload: { progress: { current: { commits } }, sourceCounts: null },
    createdAt: "",
  } as unknown as MigrationEvent;
}

function batchFixture(
  data = pageData(),
  responder: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
    Response.json({}),
) {
  const state = { data };
  const stream = { events: [] as MigrationEvent[], destroyed: false, destroy() {} };
  stream.destroy = () => {
    stream.destroyed = true;
  };
  const timeouts = new Map<number, () => void>();
  const intervals = new Map<number, () => void>();
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const navigations: string[] = [];
  let nextTimer = 0;
  let clock = 1_000;
  let invalidations = 0;
  let scopedStops = 0;
  let scrolls = 0;
  const controller = new BatchDetailController({
    getData: () => state.data as never,
    getCredentialSettings: () => ({
      sourceAuth: { hasEnvPat: true },
      allowCredentialOverride: false,
    }),
    getSearchParams: () => new URLSearchParams("status=failed&page=1"),
    invalidateAll: async () => {
      invalidations += 1;
    },
    goto: async (url) => {
      navigations.push(url);
    },
    watchScopedPage: () => () => {
      scopedStops += 1;
    },
    scrollToTop: () => {
      scrolls += 1;
    },
    fetch: (async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      return responder(url, init);
    }) as unknown as typeof fetch,
    openEventStream: () => stream,
    now: () => clock,
    timers: {
      setTimeout: (callback) => {
        nextTimer += 1;
        timeouts.set(nextTimer, callback);
        return nextTimer as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle) => {
        timeouts.delete(handle as unknown as number);
      },
      setInterval: (callback) => {
        nextTimer += 1;
        intervals.set(nextTimer, callback);
        return nextTimer as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: (handle) => {
        intervals.delete(handle as unknown as number);
      },
    },
  });
  return {
    controller,
    state,
    stream,
    timeouts,
    intervals,
    requests,
    navigations,
    advanceClock(ms: number) {
      clock += ms;
    },
    counts: () => ({ invalidations, scopedStops, scrolls }),
  };
}

describe("batch detail: progress", () => {
  test("totals active and resolved work", () => {
    const { controller, state } = batchFixture(
      pageData({
        batch: batch({
          queuedCount: 1,
          pendingCount: 1,
          runningCount: 1,
          cancellingCount: 1,
          succeededCount: 2,
          failedCount: 1,
          reconciliationRequiredCount: 1,
        }),
      }),
    );
    expect(controller.activeCount).toBe(4);
    expect(controller.isActive).toBe(true);
    expect(controller.resolvedCount).toBe(4);
    expect(controller.percentComplete).toBe(50);
    expect(controller.cancelSubmitLabel).toBe("Cancel 4 Migrations");
    expect(controller.activeMigrationNoun).toBe("migrations");
    state.data = pageData({ batch: batch({ totalCount: 0, runningCount: 1 }) });
    expect(controller.percentComplete).toBe(0);
    expect(controller.cancelSubmitLabel).toBe("Cancel 1 Migration");
    expect(controller.activeMigrationNoun).toBe("migration");
  });

  test("pauses a serialized GHES queue behind failed or review-required work", () => {
    const { controller, state } = batchFixture(
      pageData({ batch: batch({ queuedCount: 2, failedCount: 1 }) }),
    );
    expect(controller.queueBlocked).toBe(true);
    state.data = pageData({ batch: batch({ queuedCount: 2, reconciliationRequiredCount: 1 }) });
    expect(controller.queueBlocked).toBe(true);
    state.data = pageData({ batch: batch({ queuedCount: 2 }) });
    expect(controller.queueBlocked).toBe(false);
    state.data = pageData({ batch: batch({ queuedCount: 2, failedCount: 1, mixedRoute: true }) });
    expect(controller.queueBlocked).toBe(false);
    state.data = pageData({
      batch: batch({ queuedCount: 2, failedCount: 1, sourceProvider: "github" }),
    });
    expect(controller.queueBlocked).toBe(false);
    state.data = pageData({
      batch: batch({ queuedCount: 2, failedCount: 1, targetPlatform: "ghec" }),
    });
    expect(controller.queueBlocked).toBe(false);
  });

  test("labels restart by what can be restarted", () => {
    const { controller, state } = batchFixture(
      pageData({ restartableCount: 3, batch: batch({ failedCount: 2, cancelledCount: 1 }) }),
    );
    expect(controller.restartLabel).toBe("Restart 3 Failed/Cancelled");
    expect(controller.restartSubmitLabel).toBe("Restart 3 Migrations");
    expect(controller.restartSummaryNoun).toBe("migrations");
    state.data = pageData({ batch: batch({ cancelledCount: 1 }) });
    expect(controller.restartLabel).toBe("Restart 1 Cancelled");
    expect(controller.restartSubmitLabel).toBe("Restart 1 Migration");
    expect(controller.restartSummaryNoun).toBe("migration");
    state.data = pageData({ batch: batch({ failedCount: 1 }) });
    expect(controller.restartLabel).toBe("Restart 1 Failed");
  });

  test("offers actions only to unscoped viewers with work to act on", () => {
    const { controller, state } = batchFixture(pageData({ restartableCount: 0 }));
    expect(controller.showsActions).toBe(false);
    state.data = pageData({ restartableCount: 0, batch: batch({ runningCount: 1 }) });
    expect(controller.showsActions).toBe(true);
    state.data = pageData({ scoped: true });
    expect(controller.showsActions).toBe(false);
    expect(controller.scoped).toBe(true);
  });

  test("sorts live work first and keeps the newest snapshot per migration", () => {
    const { controller, stream } = batchFixture(
      pageData({
        migrations: {
          data: [row("a", "succeeded"), row("b", "running"), row("c", "failed")],
          total: 3,
          page: 1,
          totalPages: 1,
          limit: 25,
        },
      }),
    );
    expect(controller.sortedMigrations.map((migration) => migration.id)).toEqual(["b", "c", "a"]);
    expect(controller.liveById).toEqual({});
    controller.mount();
    stream.events = [
      snapshotEvent("b", 1),
      { ...snapshotEvent("b", 2), eventType: "step" } as MigrationEvent,
      snapshotEvent("b", 3),
    ];
    expect(controller.liveById.b?.snapshot.commits).toBe(3);
    expect(controller.migrations.total).toBe(3);
  });

  test("describes the route and credential defaults", () => {
    const { controller } = batchFixture();
    expect(controller.sourcePlatform.label).toBe("GitLab");
    expect(controller.targetPlatform.label).toBeString();
    expect(controller.envAuth).toEqual({
      sourceEnvApp: false,
      sourceEnvPat: true,
      targetEnvApp: false,
      targetEnvPat: false,
    });
    expect(controller.allowCredentialOverride).toBe(false);
  });
});

describe("batch detail: live updates", () => {
  test("streams events, ticks the clock and debounces a reload per burst", () => {
    const fixture = batchFixture();
    const stop = fixture.controller.mount();
    expect(fixture.controller.restartForm.state.sourceAuthMode).toBe("env-pat");
    fixture.controller.scheduleRefreshForLatestEvent();
    expect(fixture.timeouts.size).toBe(0);
    fixture.stream.events = [snapshotEvent("a", 1)];
    fixture.controller.scheduleRefreshForLatestEvent();
    fixture.controller.scheduleRefreshForLatestEvent();
    expect(fixture.timeouts.size).toBe(1);
    for (const [id, callback] of [...fixture.timeouts]) {
      fixture.timeouts.delete(id);
      callback();
    }
    expect(fixture.counts().invalidations).toBe(1);

    fixture.advanceClock(1000);
    for (const callback of fixture.intervals.values()) callback();
    expect(fixture.controller.now).toBe(2000);

    fixture.controller.scheduleRefreshForLatestEvent();
    stop();
    expect(fixture.timeouts.size).toBe(0);
    expect(fixture.intervals.size).toBe(0);
    expect(fixture.stream.destroyed).toBe(true);
  });

  test("polls a scoped page through its grant check instead of streaming", () => {
    const fixture = batchFixture(pageData({ scoped: true }));
    const stop = fixture.controller.mount();
    fixture.stream.events = [snapshotEvent("a", 1)];
    expect(fixture.controller.liveById).toEqual({});
    stop();
    expect(fixture.counts().scopedStops).toBe(1);
    expect(fixture.stream.destroyed).toBe(false);
  });

  test("keeps other query parameters when changing pages", async () => {
    const fixture = batchFixture();
    await fixture.controller.goToPage(3);
    expect(fixture.navigations).toEqual(["?status=failed&page=3"]);
    expect(fixture.counts().scrolls).toBe(1);
  });
});

describe("batch detail: cancel all", () => {
  test("cancels, reloads and closes", async () => {
    const fixture = batchFixture();
    fixture.controller.cancel.error = "Earlier";
    fixture.controller.openCancel();
    expect(fixture.controller.cancel.error).toBe("");
    await fixture.controller.confirmCancelAll();
    expect(fixture.requests[0]).toMatchObject({
      url: "/api/migrate/batches/batch-1",
      init: { method: "DELETE" },
    });
    expect(fixture.counts().invalidations).toBe(1);
    expect(fixture.controller.cancel.open).toBe(false);
  });

  test("keeps the dialog open with the reason cancellation failed", async () => {
    let response = () => Response.json({ error: "Batch already finished" }, { status: 409 });
    const fixture = batchFixture(pageData(), () => response());
    fixture.controller.openCancel();
    await fixture.controller.confirmCancelAll();
    expect(fixture.controller.cancel.error).toBe("Batch already finished");
    response = () => new Response("", { status: 500 });
    await fixture.controller.confirmCancelAll();
    expect(fixture.controller.cancel.error).toBe("Failed to cancel batch: HTTP 500");
    expect(fixture.controller.cancel.open).toBe(true);
  });

  test("shows a network failure's message", async () => {
    const fixture = batchFixture(pageData(), () => {
      throw new TypeError("Failed to fetch");
    });
    await fixture.controller.confirmCancelAll();
    expect(fixture.controller.cancel.error).toBe("Failed to fetch");
  });
});

describe("batch detail: restart", () => {
  const submit = () => ({ preventDefault() {} }) as SubmitEvent;

  test("opens a fresh restart form", () => {
    const { controller } = batchFixture();
    controller.restart.error = "Earlier";
    controller.restartResult = { restarted: 1, errors: [] };
    controller.restartForm.state.targetToken = "typed";
    controller.openRestart();
    expect(controller.restart.open).toBe(true);
    expect(controller.restart.error).toBe("");
    expect(controller.restartResult).toBeNull();
    expect(controller.restartForm.state.targetToken).toBe("");
  });

  test("closes after every migration restarted", async () => {
    const fixture = batchFixture(pageData(), () => Response.json({ restarted: 2, errors: [] }));
    fixture.controller.openRestart();
    await fixture.controller.submitRestart(submit());
    expect(fixture.requests[0]?.url).toBe("/api/migrate/batches/batch-1/restart");
    expect(JSON.parse(String(fixture.requests[0]?.init?.body))).toEqual({});
    expect(fixture.controller.restartResult).toEqual({ restarted: 2, errors: [] });
    expect(fixture.counts().invalidations).toBe(1);
    expect(fixture.controller.restart.open).toBe(false);
  });

  test("stays open to list migrations that did not restart", async () => {
    const result = { restarted: 1, errors: [{ id: "m-2", error: "Target exists" }] };
    const fixture = batchFixture(pageData(), () => Response.json(result));
    fixture.controller.openRestart();
    await fixture.controller.submitRestart(submit());
    expect(fixture.controller.restartResult).toEqual(result);
    expect(fixture.controller.restart.open).toBe(true);
  });

  test("keeps the form open with the reason the restart failed", async () => {
    let response = () => Response.json({ error: "Batch is still running" }, { status: 409 });
    const fixture = batchFixture(pageData(), () => response());
    fixture.controller.openRestart();
    await fixture.controller.submitRestart(submit());
    expect(fixture.controller.restart.error).toBe("Batch is still running");
    response = () => new Response("<html>", { status: 502 });
    await fixture.controller.submitRestart(submit());
    expect(fixture.controller.restart.error).toBe("Failed to restart batch: HTTP 502");
    expect(fixture.controller.restartResult).toBeNull();
  });

  test("names a non-Error failure as a failed restart request", async () => {
    const fixture = batchFixture(pageData(), () => {
      throw "offline";
    });
    await fixture.controller.submitRestart(submit());
    expect(fixture.controller.restart.error).toBe("Restart request failed");
  });
});
