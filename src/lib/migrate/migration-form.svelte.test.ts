import { beforeAll, describe, expect, test } from "bun:test";
import type { createMigrationForm as CreateMigrationForm } from "./migration-form.svelte";

let createMigrationForm: typeof CreateMigrationForm;

beforeAll(async () => {
  (globalThis as unknown as { $state: <Value>(value: Value) => Value }).$state = (value) => value;
  ({ createMigrationForm } = await import("./migration-form.svelte"));
});

describe("migration form state", () => {
  test("selects environment auth by precedence and resets every input", () => {
    const form = createMigrationForm(() => ({
      targetEnvApp: false,
      targetEnvPat: true,
    }));

    form.initAuthModes();
    expect(form.state.targetAuthMode).toBe("env-pat");

    Object.assign(form.state, {
      targetToken: "target-secret",
      targetAppId: "3",
      targetAppKey: "target-key",
      targetAppInstallationId: "4",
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
      targetAuthMode: "env-pat",
      targetToken: "",
      targetAppId: "",
      targetAppKey: "",
      targetAppInstallationId: "",
      skipReleases: false,
      migrationMode: "dry-run",
      directPassthrough: false,
      noSslVerify: false,
      targetRepoVisibility: "",
    });
  });

  test("serializes PAT credentials and omits blank values", () => {
    const form = createMigrationForm(() => ({
      targetEnvApp: false,
      targetEnvPat: false,
    }));
    form.initAuthModes();
    expect(form.buildPayload().targetToken).toBeUndefined();
    form.state.targetToken = "target-token";

    expect(form.buildPayload()).toEqual({
      targetToken: "target-token",
      targetApp: undefined,
      skipReleases: false,
      lockSource: false,
      archiveSource: false,
      directPassthrough: false,
      noSslVerify: false,
      targetRepoVisibility: undefined,
    });
  });

  test("serializes App credentials and production execution options", () => {
    const form = createMigrationForm(() => ({
      targetEnvApp: false,
      targetEnvPat: false,
    }));
    Object.assign(form.state, {
      targetAuthMode: "app",
      targetAppId: "target-app",
      targetAppKey: "target-key",
      targetAppInstallationId: "target-installation",
      skipReleases: true,
      migrationMode: "production",
      directPassthrough: true,
      noSslVerify: true,
      targetRepoVisibility: "internal",
    });

    expect(form.buildPayload()).toEqual({
      targetToken: undefined,
      targetApp: {
        appId: "target-app",
        privateKey: "target-key",
        installationId: "target-installation",
      },
      skipReleases: true,
      lockSource: true,
      archiveSource: true,
      directPassthrough: true,
      noSslVerify: true,
      targetRepoVisibility: "internal",
    });
  });
});
