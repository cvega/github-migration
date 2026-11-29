import { expect, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import type { GitHubClients } from "$lib/server/core/github";
import { MigrationRetired } from "../runs/retirement";
import { classifyNativeFailure, resumeNativeToGhecMigration } from "./native-to-ghec";

test("validates the source checkpoint before constructing the resume event", async () => {
  const messages: string[] = [];
  const clients = {
    target: {},
    targetGraphql: {},
  } as unknown as GitHubClients;
  const migration = {
    id: "native-resume",
    githubMigrationId: null,
    sourceApiUrl: "https://bitbucket.example/rest/api/1.0",
    targetApiUrl: "https://api.github.com",
    state: "running",
    requestOptions: JSON.stringify({ targetRepoVisibility: "private", skipReleases: true }),
    startedAt: "2026-08-18T00:00:00.000Z",
  } as Migration;
  const result = await resumeNativeToGhecMigration({
    emit: (event) => {
      if (event.eventType === "step") messages.push(event.payload.message);
    },
    migration,
    dependencies: {
      resolveTargetAuth: () => ({ token: "target-token" }),
      createClients: () => clients,
      abortMigration: async () => true,
      monitorGhecMigration: async () => {
        throw new Error("monitor should not run");
      },
    },
    getSourceExportId: () => "41",
    getSourceClient: () => ({ apiUrl: migration.sourceApiUrl }),
    resumeMessage: (exportId) => `Resuming Bitbucket export ${exportId}`,
    executeFromExport: async (request, sourceClient, targetClients) => {
      expect(request).toMatchObject({ targetRepoVisibility: "private", skipReleases: true });
      expect(sourceClient.apiUrl).toBe(migration.sourceApiUrl);
      expect(targetClients).toBe(clients);
      migration.state = "succeeded";
      return migration;
    },
  });

  expect(result.state).toBe("succeeded");
  expect(messages).toEqual(["Resuming Bitbucket export 41"]);
});

test.each([
  { reason: "retirement", cancels: false, state: "reconciliation_required" },
  { reason: "operator", cancels: true, state: "cancelled" },
])(
  "classifies an abort for $reason by whether it may cancel the remote import",
  async ({ reason, cancels, state }) => {
    const controller = new AbortController();
    controller.abort(reason === "retirement" ? new MigrationRetired() : new Error("Operator"));
    let aborted = 0;
    const result = await classifyNativeFailure({
      signal: controller.signal,
      migration: {
        id: "native-abort",
        githubMigrationId: "saved-id",
        state: "running",
        startedAt: "2026-08-18T00:00:00.000Z",
      } as Migration,
      clients: {} as GitHubClients,
      sourceWriteMayHaveSucceeded: false,
      remoteStartMayHaveSucceeded: false,
      abortMigration: async () => {
        aborted += 1;
        return true;
      },
    });
    expect(aborted).toBe(cancels ? 1 : 0);
    expect(result.state).toBe(state);
  },
);
