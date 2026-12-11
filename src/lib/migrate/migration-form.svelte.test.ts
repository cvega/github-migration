import { beforeAll, describe, expect, test } from "bun:test";
import type { createMigrationForm as CreateMigrationForm } from "./migration-form.svelte";

let createMigrationForm: typeof CreateMigrationForm;

beforeAll(async () => {
  (globalThis as unknown as { $state: <Value>(value: Value) => Value }).$state = (value) => value;
  ({ createMigrationForm } = await import("./migration-form.svelte"));
});

describe("migration form state", () => {
  test("resets every input", () => {
    const form = createMigrationForm();

    Object.assign(form.state, {
      skipReleases: true,
      migrationMode: "production",
      directPassthrough: true,
      noSslVerify: true,
      targetRepoVisibility: "private",
    });

    form.reset();
    expect(JSON.parse(JSON.stringify(form.buildPayload()))).toEqual({});
    expect(form.state).toEqual({
      useSavedOptions: true,
      skipReleases: false,
      migrationMode: "unlocked",
      directPassthrough: false,
      noSslVerify: false,
      targetRepoVisibility: undefined,
    });
  });

  test("serializes production execution options", () => {
    const form = createMigrationForm();
    Object.assign(form.state, {
      skipReleases: true,
      migrationMode: "production",
      directPassthrough: true,
      noSslVerify: true,
      targetRepoVisibility: "internal",
    });

    expect(form.buildPayload()).toEqual({
      skipReleases: true,
      lockSource: true,
      archiveSource: true,
      directPassthrough: true,
      noSslVerify: true,
      targetRepoVisibility: "internal",
    });
  });
});
