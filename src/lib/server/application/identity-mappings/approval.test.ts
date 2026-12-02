/**
 * Characterizes how an invitation request is validated and how each invitation
 * outcome is reported. The invitation itself is replaced, so no request leaves the
 * process; the mannequins route test covers the real request sequence.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as mannequins from "$lib/server/application/mannequins";
import { closeStore, initStore } from "$lib/server/core/db";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { inviteIdentity } from "./approval";

const keys = [
  "GHEC_TARGET_TOKEN",
  "GHEC_TARGET_ORGS",
  "GHEC_TARGET_APP_ID",
  "GHEC_TARGET_APP_PRIVATE_KEY",
  "GHEC_TARGET_APP_INSTALLATION_ID",
  "GHES_TARGET_URL",
  "GHES_TARGET_ORGS",
  "GHES_TARGET_TOKEN",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const locals = { authEnabled: false } as App.Locals;
type Outcome = Awaited<ReturnType<typeof mannequins.inviteMappedMannequin>>;
let invite: ReturnType<typeof spyOn<typeof mannequins, "inviteMappedMannequin">>;

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
  for (const key of keys) delete process.env[key];
  process.env.GHEC_TARGET_ORGS = "cloud-org";
  process.env.GHEC_TARGET_TOKEN = "cloud-token";
  process.env.GHES_TARGET_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_ORGS = "server-org";
  process.env.GHES_TARGET_TOKEN = "server-token";
  invite = spyOn(mannequins, "inviteMappedMannequin");
});

afterEach(() => {
  invite.mockRestore();
  closeStore();
  for (const key of keys) {
    const value = original.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const answer = (outcome: Outcome) => invite.mockImplementation(async () => outcome);

function form(fields: Record<string, string> = {}): FormData {
  const data = new FormData();
  const values = {
    target: " ghes ",
    organization: " server-org ",
    mannequinId: "M1",
    targetLogin: "octocat",
    ...fields,
  };
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

describe("inviting a mapped identity", () => {
  test.each([
    ["an unknown target", { target: "unknown" }, "Choose a configured target organization."],
    ["no target", { target: "" }, "Choose a configured target organization."],
    [
      "another target's organization",
      { organization: "cloud-org" },
      "Choose a configured target organization.",
    ],
    ["an invalid mannequin ID", { mannequinId: "M 1" }, "The mannequin identifier is invalid."],
    // The mannequin ID is the stored key, so it is refused rather than trimmed.
    ["a padded mannequin ID", { mannequinId: " M1 " }, "The mannequin identifier is invalid."],
    ["a padded login", { targetLogin: "octocat " }, "Enter a valid GitHub username."],
    ["an invalid login", { targetLogin: "-octocat" }, "Enter a valid GitHub username."],
  ])("rejects %s without inviting", async (_name, fields, error) => {
    const result = await inviteIdentity(locals, form(fields));
    expect(result).toMatchObject({ status: 400, data: { error } });
    expect(invite).not.toHaveBeenCalled();
  });

  test("returns the mannequin ID with every failure", async () => {
    const result = await inviteIdentity(locals, form({ targetLogin: "" }));
    expect(result).toMatchObject({ status: 400, data: { mannequinId: "M1" } });
  });

  test("requires configured target authentication", async () => {
    delete process.env.GHES_TARGET_TOKEN;
    expect(await inviteIdentity(locals, form())).toMatchObject({
      status: 503,
      data: { mannequinId: "M1", error: "Target authentication is not configured." },
    });
    expect(invite).not.toHaveBeenCalled();
  });

  test("refuses a target credential that matches another target's token", async () => {
    process.env.GHEC_TARGET_TOKEN = "server-token";
    const result = await inviteIdentity(
      locals,
      form({ target: "ghec", organization: "cloud-org" }),
    );
    expect(result).toMatchObject({
      status: 503,
      data: { mannequinId: "M1", error: expect.stringContaining("GHES administrator token") },
    });
    expect(invite).not.toHaveBeenCalled();
  });

  test("invites with the exact input and reports the login GitHub returns", async () => {
    answer({ outcome: "invitation sent", targetLogin: "Octocat" });
    expect(await inviteIdentity(locals, form())).toEqual({
      mannequinId: "M1",
      success: "Invitation sent to @Octocat.",
    });
    expect(invite).toHaveBeenCalledTimes(1);
    const [client, target, ...rest] = invite.mock.calls[0]!;
    expect(client).toBeDefined();
    expect(target).toMatchObject({ id: "ghes", apiUrl: "https://ghes.example.com/api/v3" });
    expect(rest).toEqual(["server-org", "M1", "octocat", locals]);
  });

  test("does not report success for an invitation already sent or uncertain", async () => {
    answer({ outcome: "invitation already sent or uncertain" });
    expect(await inviteIdentity(locals, form())).toMatchObject({
      status: 409,
      data: {
        mannequinId: "M1",
        error: "An invitation is already sent or its outcome is uncertain; verify it in GitHub.",
      },
    });
  });

  test.each([
    [404, 400, "@octocat is not a visible member of server-org. The mapping was saved."],
    [401, 502, "The target credential cannot create this invitation. The mapping was saved."],
    [403, 502, "The target credential cannot create this invitation. The mapping was saved."],
  ] as const)("maps an invitation rejected with HTTP %s to %s", async (status, code, error) => {
    answer({ outcome: "invitation rejected", status });
    expect(await inviteIdentity(locals, form())).toMatchObject({
      status: code,
      data: { mannequinId: "M1", error },
    });
  });

  test("leaves an uncertain invitation for review", async () => {
    answer({ outcome: "invitation outcome uncertain" });
    expect(await inviteIdentity(locals, form())).toMatchObject({
      status: 502,
      data: {
        mannequinId: "M1",
        error: "The invitation outcome is uncertain. Verify it in GitHub before retrying.",
      },
    });
  });
});
