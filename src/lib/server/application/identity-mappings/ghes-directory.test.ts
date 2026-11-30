import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { GhesSshClient } from "$lib/server/migrate/ghes/ssh";
import { byteConnection, utf8 } from "$lib/server/migrate/ghes/ssh-bytes.fixture";
import { readGhesDirectory } from "./ghes-directory";

const keys = [
  "GHES_TARGET_API_URL",
  "GHES_TARGET_ORG",
  "GHES_TARGET_ADMIN_USERNAME",
  "GHES_TARGET_ADMIN_PAT",
  "GHES_TARGET_SSH_PRIVATE_KEY",
  "GHES_TARGET_SSH_HOST_KEY_SHA256",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
let stubs: { mockRestore(): void }[] = [];

beforeEach(() => {
  // Inert placeholders: SSH is stubbed and REST answers in-process, so nothing connects.
  Object.assign(process.env, {
    GHES_TARGET_API_URL: "https://ghes.example",
    GHES_TARGET_ORG: "target",
    GHES_TARGET_ADMIN_USERNAME: "inert-admin",
    GHES_TARGET_ADMIN_PAT: "inert-admin-marker",
    GHES_TARGET_SSH_PRIVATE_KEY: "-----BEGIN INERT PLACEHOLDER-----",
    GHES_TARGET_SSH_HOST_KEY_SHA256: "SHA256:inert",
  });
});
afterEach(() => {
  for (const stub of stubs) stub.mockRestore();
  stubs = [];
  for (const key of keys) {
    const value = original.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function stubSsh(stdout: string) {
  const disconnect = spyOn(GhesSshClient.prototype, "disconnect").mockReturnValue(undefined);
  stubs.push(
    spyOn(GhesSshClient.prototype, "connect").mockResolvedValue(undefined),
    spyOn(GhesSshClient.prototype, "userExport").mockResolvedValue({ stdout, stderr: "" }),
    disconnect,
  );
  return disconnect;
}

test("reads every user from the SSH export and every team slug of the organization", async () => {
  const disconnect = stubSsh("jsmith,jsmith@corp.example,user\nroot-admin,,admin\n");
  const requests: { url: string; authorization: string | null }[] = [];
  const directory = await readGhesDirectory(
    "ghes",
    "target",
    new AbortController().signal,
    async (input, init) => {
      const url = new URL(String(input));
      requests.push({
        url: url.href,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      const page = url.searchParams.get("page") ?? "1";
      const next = `<https://ghes.example/api/v3/orgs/target/teams?per_page=100&page=2>; rel="next"`;
      return Response.json(page === "1" ? [{ slug: "release_managers" }] : [{ slug: "platform" }], {
        headers: page === "1" ? { link: next } : {},
      });
    },
  );
  expect(directory).toEqual({
    users: [
      { login: "jsmith", email: "jsmith@corp.example" },
      { login: "root-admin", email: null },
    ],
    teams: ["release_managers", "platform"],
  });
  expect(requests.map((request) => request.url)).toEqual([
    "https://ghes.example/api/v3/orgs/target/teams?per_page=100",
    "https://ghes.example/api/v3/orgs/target/teams?per_page=100&page=2",
  ]);
  expect(requests[0]?.authorization).toBe("token inert-admin-marker");
  expect(disconnect).toHaveBeenCalledTimes(1);
});

test("an export that cannot be read fails the check and still closes the connection", async () => {
  const disconnect = stubSsh("");
  const transport = async () => Response.json([]);
  await expect(
    readGhesDirectory("ghes", "target", new AbortController().signal, transport),
  ).rejects.toThrow("GHES user export listed no users");
  expect(disconnect).toHaveBeenCalledTimes(1);
});

test("the export is the site-admin utility's read, sent as one fixed command", async () => {
  const commands: string[] = [];
  const connection = byteConnection(
    () => ({ stdout: [utf8("jsmith,j@corp.example\n")] }),
    commands,
  );
  const ssh = new GhesSshClient(
    {
      profile: { id: "ghes" } as never,
      siteAdminUsername: "inert-admin",
      siteAdminToken: "inert",
      sshHost: "ghes.example",
      sshPort: 122,
      sshUsername: "admin",
      sshPrivateKey: "-----BEGIN INERT PLACEHOLDER-----",
      sshHostFingerprint: "inert",
      remoteDirectory: "/home/admin",
    },
    connection as never,
  );
  await ssh.connect();
  expect((await ssh.userExport()).stdout).toBe("jsmith,j@corp.example\n");
  expect(commands).toEqual(["ghe-user-csv -o"]);
});
