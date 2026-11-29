import { describe, expect, test } from "bun:test";
import type { CreateMigrationRequest } from "$lib/migrate/types";
import { ActiveMigrationRuns } from "./active";
import { isMigrationRetirement } from "./retirement";

function request(sourceRepo: string): CreateMigrationRequest {
  return {
    sourceRepo,
    targetOrg: "acme-cloud",
    sourceToken: "source-token",
    targetToken: "target-token",
  };
}

describe("active migration run ownership", () => {
  test("claims, attaches, and finishes an active run", () => {
    const runs = new ActiveMigrationRuns();
    const registration = runs.claim("migration-1");
    expect(registration).not.toBeNull();
    if (!registration) throw new Error("run was not claimed");

    expect(runs.attach("migration-1", registration.token, Promise.resolve())).toBe(true);
    expect(runs.isActive("migration-1")).toBe(true);
    expect([...runs.activeIds()]).toEqual(["migration-1"]);
    expect(runs.claim("migration-1")).toBeNull();

    expect(runs.finish("migration-1", registration.token)).toBe(true);
    expect(runs.isActive("migration-1")).toBe(false);
    expect(runs.abort("migration-1")).toBe(false);
  });

  test("rejects stale completion tokens without disturbing a newer run", () => {
    const runs = new ActiveMigrationRuns();
    const stale = runs.claim("migration-1");
    if (!stale) throw new Error("initial run was not claimed");
    expect(runs.finish("migration-1", stale.token)).toBe(true);

    const current = runs.claim("migration-1");
    if (!current) throw new Error("replacement run was not claimed");
    expect(runs.attach("migration-1", stale.token, Promise.resolve())).toBe(false);
    expect(runs.finish("migration-1", stale.token)).toBe(false);
    expect(runs.owns("migration-1", current.token)).toBe(true);
  });

  test("aborts an owned run at most once", () => {
    const runs = new ActiveMigrationRuns();
    const registration = runs.claim("migration-1");
    if (!registration) throw new Error("run was not claimed");

    expect(runs.abort("migration-1")).toBe(true);
    expect(registration.signal.aborted).toBe(true);
    expect(runs.abort("migration-1")).toBe(false);
    expect(runs.claim("recovery", true)?.signal.aborted).toBe(true);
  });
});

describe("queued migration requests", () => {
  test("takes queued credentials exactly once", () => {
    const runs = new ActiveMigrationRuns();
    const queued = request("acme/widget");
    runs.enqueue("migration-1", queued);

    expect(runs.takeQueued("migration-1")).toBe(queued);
    expect(runs.takeQueued("migration-1")).toBeUndefined();
  });

  test("replaces and drops queued requests by migration id", () => {
    const runs = new ActiveMigrationRuns();
    runs.enqueue("migration-1", request("acme/original"));
    runs.enqueue("migration-1", request("acme/replacement"));

    expect(runs.dropQueued("migration-1")).toBe(true);
    expect(runs.dropQueued("migration-1")).toBe(false);
    expect(runs.takeQueued("migration-1")).toBeUndefined();
  });
});

describe("migration run retirement", () => {
  test("fences new claims, aborts live runs with a retirement reason and awaits settlement", async () => {
    const runs = new ActiveMigrationRuns();
    const registration = runs.claim("migration-1");
    if (!registration) throw new Error("run was not claimed");
    const settled = new Promise<void>((resolve) => {
      registration.signal.addEventListener("abort", () => {
        expect(isMigrationRetirement(registration.signal)).toBe(true);
        expect(runs.isRetired("migration-1", registration.token)).toBe(true);
        queueMicrotask(() => {
          runs.finish("migration-1", registration.token);
          resolve();
        });
      });
    });
    runs.attach("migration-1", registration.token, settled);

    expect(await runs.retire(1000)).toBe(true);
    expect(runs.retiring).toBe(true);
    expect(runs.claim("migration-2")).toBeNull();
    expect(runs.isActive("migration-1")).toBe(false);
    expect(runs.isRetired("migration-1", registration.token)).toBe(false);

    runs.reopen();
    expect(runs.claim("migration-2")).not.toBeNull();
  });

  test("does not treat an operator cancellation as a retirement", async () => {
    const runs = new ActiveMigrationRuns();
    const registration = runs.claim("migration-1");
    if (!registration) throw new Error("run was not claimed");
    runs.attach("migration-1", registration.token, Promise.resolve());
    runs.abort("migration-1");
    await runs.retire(1000);
    expect(isMigrationRetirement(registration.signal)).toBe(false);
    expect(runs.isRetired("migration-1", registration.token)).toBe(false);
  });

  test("reports unsettled runs when the deadline passes", async () => {
    const runs = new ActiveMigrationRuns();
    const registration = runs.claim("migration-1");
    if (!registration) throw new Error("run was not claimed");
    runs.attach("migration-1", registration.token, new Promise<void>(() => {}));
    expect(await runs.retire(10)).toBe(false);
    expect(runs.isActive("migration-1")).toBe(true);
  });
});
