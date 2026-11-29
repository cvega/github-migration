import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planRecording, runRecording } from "../record-cloud-fixtures";
import { BITBUCKET_CLOUD_POLICY, CLOUD_FIXTURE_POLICIES, GITLAB_COM_POLICY } from "./policy";
import {
  type CloudFixture,
  createReplayTransport,
  FixtureRecordingError,
  parseFixture,
  recordFixture,
  serializeFixture,
  type Transport,
  writeFixture,
} from "./recorder";
import {
  SYNTHETIC_AUTHORIZATION,
  SYNTHETIC_BITBUCKET_EMAIL,
  SYNTHETIC_BITBUCKET_TOKEN,
  SYNTHETIC_GITLAB_TOKEN,
  SYNTHETIC_PRIVATE_VALUES,
  SYNTHETIC_REQUESTS,
  syntheticTransport,
} from "./synthetic-sources";

const PROVIDERS = ["gitlab-com", "bitbucket-cloud"] as const;
const realFetch = globalThis.fetch;
let directory = "";

beforeAll(async () => {
  // Any accidental network use fails the suite instead of reaching a cloud service.
  globalThis.fetch = (() => {
    throw new Error("network access is not allowed in recorder tests");
  }) as unknown as typeof fetch;
  directory = await mkdtemp(join(tmpdir(), "cloud-fixtures-"));
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await rm(directory, { recursive: true, force: true });
});

function recordSynthetic(provider: (typeof PROVIDERS)[number], seen: Request[] = []) {
  return recordFixture({
    policy: CLOUD_FIXTURE_POLICIES[provider],
    transport: syntheticTransport(provider, seen),
    authorization: SYNTHETIC_AUTHORIZATION[provider],
    requests: SYNTHETIC_REQUESTS[provider],
    maxPages: 2,
    synthetic: true,
  });
}

function respond(body: unknown, init: ResponseInit = {}): Transport {
  return async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status: 200,
      ...init,
    });
}

async function recordingError(promise: Promise<unknown>): Promise<FixtureRecordingError> {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(FixtureRecordingError);
  return error as FixtureRecordingError;
}

function expectNoPrivateValues(text: string) {
  for (const value of SYNTHETIC_PRIVATE_VALUES) expect(text).not.toContain(value);
  expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
}

describe("synthetic recordings", () => {
  for (const provider of PROVIDERS) {
    test(`${provider} matches the committed synthetic fixture without private values`, async () => {
      const seen: Request[] = [];
      const fixture = await recordSynthetic(provider, seen);
      const committed = await readFile(
        new URL(`./${provider}.synthetic.json`, import.meta.url),
        "utf8",
      );

      expect(serializeFixture(fixture)).toBe(committed);
      expect(serializeFixture(await recordSynthetic(provider))).toBe(committed);
      expectNoPrivateValues(committed);
      expect(fixture.routeVerification).toBe("none");
      for (const request of seen) {
        expect(request.method).toBe("GET");
        expect(request.redirect).toBe("manual");
        expect(new URL(request.url).origin).toBe(CLOUD_FIXTURE_POLICIES[provider].origin);
      }
    });
  }

  test("an error response keeps its status and drops its body", async () => {
    const fixture = parseFixture(
      await readFile(new URL("./gitlab-com.synthetic.json", import.meta.url), "utf8"),
    );
    const forbidden = fixture.exchanges.find((exchange) => exchange.response.status === 403);
    expect(forbidden?.response.body).toBeNull();
  });

  test("an opaque cursor link survives only as an aliased cursor and is not followed", async () => {
    const seen: Request[] = [];
    const fixture = await recordSynthetic("bitbucket-cloud", seen);
    const branches = fixture.exchanges.filter((e) => e.endpoint === "repository-branches");
    expect(branches).toHaveLength(1);
    const body = branches[0]?.response.body as { next: string } | undefined;
    expect(body?.next).toEndWith("?pagelen=1&cursor=cursor-1");
    expect(seen.some((request) => request.url.includes("after="))).toBe(false);
  });
});

describe("replay", () => {
  test("answers recorded requests deterministically and refuses anything else", async () => {
    const fixture = parseFixture(
      await readFile(new URL("./bitbucket-cloud.synthetic.json", import.meta.url), "utf8"),
    );
    const replay = createReplayTransport(fixture);
    const url = "https://api.bitbucket.org/2.0/repositories/workspace-1?pagelen=1&page=2";
    const first = await (await replay(new Request(url))).json();
    const second = await (await replay(new Request(url))).json();
    expect(first).toEqual(second);
    expect(first.values[0].slug).toBe("repository-2");

    await recordingError(replay(new Request("https://api.bitbucket.org/2.0/repositories/other")));
    await recordingError(
      replay(new Request("https://example.invalid/2.0/repositories/workspace-1")),
    );
    await recordingError(replay(new Request(url, { method: "POST" })));
  });

  test("replays a recorded error status without a body", async () => {
    const fixture = await recordSynthetic("gitlab-com");
    const response = await createReplayTransport(fixture)(
      new Request(
        "https://gitlab.com/api/v4/projects/project-path-1/protected_branches?per_page=100",
      ),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("");
  });
});

describe("transport safety", () => {
  const base = {
    policy: BITBUCKET_CLOUD_POLICY,
    authorization: SYNTHETIC_AUTHORIZATION["bitbucket-cloud"],
    requests: [{ endpoint: "repository", params: { workspace: "w", repository: "r" } }],
  };

  test("refuses redirects, including cross-origin ones, without echoing their target", async () => {
    for (const status of [301, 302, 307, 308]) {
      const error = await recordingError(
        recordFixture({
          ...base,
          transport: respond("", { status, headers: { Location: "https://evil.invalid/steal" } }),
        }),
      );
      expect(error.message).toBe(`repository: redirect refused (status ${status})`);
    }
  });

  test("refuses a response answered from another origin", async () => {
    const transport: Transport = async () => {
      const response = new Response("{}");
      Object.defineProperty(response, "url", { value: "https://evil.invalid/2.0/x" });
      return response;
    };
    await recordingError(recordFixture({ ...base, transport }));
    const followed: Transport = async () => {
      const response = new Response("{}");
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    };
    await recordingError(recordFixture({ ...base, transport: followed }));
  });

  test("rejects endpoints and query parameters outside the allowlist before sending", async () => {
    const seen: Request[] = [];
    const transport = syntheticTransport("bitbucket-cloud", seen);
    await recordingError(
      recordFixture({ ...base, transport, requests: [{ endpoint: "user", params: {} }] }),
    );
    await recordingError(
      recordFixture({
        ...base,
        transport,
        requests: [
          {
            endpoint: "workspace-repositories",
            params: { workspace: "w" },
            query: { q: 'name="x"' },
          },
        ],
      }),
    );
    await recordingError(
      recordFixture({
        ...base,
        transport,
        requests: [
          {
            endpoint: "workspace-repositories",
            params: { workspace: "w" },
            query: { pagelen: "500" },
          },
        ],
      }),
    );
    await recordingError(
      recordFixture({ ...base, transport, requests: [{ endpoint: "repository", params: {} }] }),
    );
    await recordingError(recordFixture({ ...base, transport, maxPages: 11 }));
    expect(seen).toHaveLength(0);
  });

  test("refuses path parameters that would normalize to another endpoint before sending", async () => {
    const seen: Request[] = [];
    const transport = syntheticTransport("bitbucket-cloud", seen);
    for (const params of [
      { workspace: "w", repository: ".." },
      { workspace: "..", repository: "r" },
      { workspace: "w", repository: "." },
      { workspace: "w", repository: "%2e%2e" },
      { workspace: "w/x", repository: "r" },
      { workspace: "w", repository: "r?x=1" },
    ]) {
      const error = await recordingError(
        recordFixture({ ...base, transport, requests: [{ endpoint: "repository", params }] }),
      );
      expect(error.message).toBe("repository: path parameter is not allowed");
    }
    for (const project of ["..", "g/../h", "g/./h", "g//h", "/g", "g/"]) {
      await recordingError(
        recordFixture({
          policy: GITLAB_COM_POLICY,
          authorization: `Bearer ${SYNTHETIC_GITLAB_TOKEN}`,
          transport,
          requests: [{ endpoint: "project", params: { project } }],
        }),
      );
    }
    expect(seen).toHaveLength(0);
  });

  test("does not follow or record next links whose path is not canonical", async () => {
    const seen: Request[] = [];
    const transport: Transport = async (request) => {
      seen.push(request);
      return new Response(
        JSON.stringify({
          next: `${BITBUCKET_CLOUD_POLICY.origin}/2.0/repositories/w%2Fx?page=2`,
          values: [],
        }),
      );
    };
    await recordingError(
      recordFixture({
        ...base,
        transport,
        maxPages: 3,
        requests: [{ endpoint: "workspace-repositories", params: { workspace: "w" } }],
      }),
    );
    expect(seen).toHaveLength(1);
  });

  test("emits only fixed allowed content types", async () => {
    const record = (contentType: string) =>
      recordFixture({
        ...base,
        transport: respond({}, { headers: { "Content-Type": contentType } }),
      }).then((fixture) => fixture.exchanges[0]?.response.headers);
    expect(await record("application/json; charset=utf-8")).toEqual({
      "content-type": "application/json",
    });
    for (const contentType of [
      "application/vnd.acme-secret-project+json",
      "application/x-payments-api",
      "text/html",
      "application/json-patch+json",
    ]) {
      expect(await record(contentType)).toEqual({});
    }
  });

  test("refuses pagination links that leave the provider origin", async () => {
    const error = await recordingError(
      recordFixture({
        ...base,
        transport: respond({ next: "https://evil.invalid/2.0/repositories/w?page=2", values: [] }),
        requests: [{ endpoint: "workspace-repositories", params: { workspace: "w" } }],
      }),
    );
    expect(error.message).not.toContain("evil.invalid");
  });

  test("does not follow a next link for another workspace", async () => {
    const seen: Request[] = [];
    const transport: Transport = async (request) => {
      seen.push(request);
      return new Response(
        JSON.stringify({ next: `${BITBUCKET_CLOUD_POLICY.origin}/2.0/repositories/other?page=2` }),
      );
    };
    const fixture = await recordFixture({
      ...base,
      transport,
      maxPages: 3,
      requests: [{ endpoint: "workspace-repositories", params: { workspace: "w" } }],
    });
    expect(seen).toHaveLength(1);
    expect(fixture.exchanges).toHaveLength(1);
  });

  test("hides transport failures, oversized bodies and invalid JSON behind generic messages", async () => {
    const failing: Transport = async () => {
      throw new Error(`connect failed with ${SYNTHETIC_BITBUCKET_TOKEN}`);
    };
    const failed = await recordingError(recordFixture({ ...base, transport: failing }));
    expect(failed.message).toBe("repository: request failed");

    const declared = respond("{}", { headers: { "Content-Length": "999999" } });
    await recordingError(recordFixture({ ...base, transport: declared, maxBodyBytes: 10 }));
    const streamed = respond(JSON.stringify({ slug: "x".repeat(64) }));
    await recordingError(recordFixture({ ...base, transport: streamed, maxBodyBytes: 10 }));

    const invalid = await recordingError(
      recordFixture({ ...base, transport: respond(`not json ${SYNTHETIC_BITBUCKET_EMAIL}`) }),
    );
    expect(invalid.message).toBe("repository: response is not JSON (status 200)");
  });

  test("drops values whose type does not match the allowlist", async () => {
    const fixture = await recordFixture({
      ...base,
      transport: respond({
        is_private: "yes",
        size: -1,
        has_wiki: null,
        scm: "hg",
        uuid: 7,
        slug: { nested: "x" },
        mainbranch: ["main"],
      }),
    });
    expect(fixture.exchanges[0]?.response.body).toEqual({ has_wiki: null });
  });

  test("fails closed when a kept value matches a credential", async () => {
    const error = await recordingError(
      recordFixture({
        ...base,
        secrets: ["98765"],
        transport: respond({ size: 98_765 }),
      }),
    );
    expect(error.message).toBe("Sanitized fixture still contains a credential");
  });

  test("keeps only numeric GitLab pagination headers and sanitizes Link targets", async () => {
    const fixture = await recordFixture({
      policy: GITLAB_COM_POLICY,
      authorization: `Bearer ${SYNTHETIC_GITLAB_TOKEN}`,
      transport: respond([], {
        headers: {
          "Content-Type": "Application/JSON; charset=utf-8",
          "X-Total": "not-a-number",
          "X-Total-Pages": "3",
          Link: '<https://gitlab.com/api/v4/projects/123/repository/branches?page=2&per_page=20&id_after=99>; rel="next", <https://gitlab.com/x>; rel="self"',
        },
      }),
      requests: [{ endpoint: "project-branches", params: { project: "123" } }],
    });
    const exchange = fixture.exchanges[0];
    expect(exchange?.request.path).toBe("/api/v4/projects/1/repository/branches");
    expect(exchange?.response.headers).toEqual({
      "content-type": "application/json",
      link: '<https://gitlab.com/api/v4/projects/1/repository/branches?page=2&per_page=20&cursor=cursor-1>; rel="next"',
      "x-total-pages": "3",
    });
  });

  test("fails closed when a recorded name coincides with a kept value", async () => {
    const error = await recordingError(
      recordFixture({
        ...base,
        requests: [{ endpoint: "repository", params: { workspace: "w", repository: "git" } }],
        transport: respond({ scm: "git" }),
      }),
    );
    expect(error.message).toBe("Sanitized fixture still contains a recorded identifier");
  });
});

describe("durable writes", () => {
  test("writes owner-only JSON and refuses to overwrite without permission", async () => {
    const fixture = await recordSynthetic("gitlab-com");
    const path = join(directory, "nested", "fixture.json");
    await writeFixture(path, fixture);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(parseFixture(await readFile(path, "utf8"))).toEqual(fixture);
    await expect(writeFixture(path, fixture)).rejects.toThrow();
    await writeFixture(path, fixture, { overwrite: true });
    await recordingError(writeFixture(join(directory, "fixture.txt"), fixture));
  });

  test("rejects fixtures that claim route verification", () => {
    const fixture = { ...({} as CloudFixture), routeVerification: "verified" };
    expect(() => serializeFixture(fixture as unknown as CloudFixture)).toThrow();
  });
});

describe("recording command", () => {
  const gitlabEnv = { GITLAB_COM_FIXTURE_TOKEN: SYNTHETIC_GITLAB_TOKEN };
  const bitbucketEnv = {
    BITBUCKET_CLOUD_FIXTURE_EMAIL: SYNTHETIC_BITBUCKET_EMAIL,
    BITBUCKET_CLOUD_FIXTURE_API_TOKEN: SYNTHETIC_BITBUCKET_TOKEN,
  };

  test("requires explicit authorization, credentials and scope", () => {
    const out = ["--out", "x.json"];
    expect(() => planRecording(["gitlab-com", "--group", "g", ...out], gitlabEnv)).toThrow(
      "--authorized",
    );
    expect(() => planRecording(["gitlab-com", "--authorized", "--group", "g", ...out], {})).toThrow(
      "GITLAB_COM_FIXTURE_TOKEN",
    );
    expect(() => planRecording(["gitlab-com", "--authorized", ...out], gitlabEnv)).toThrow(
      "--group",
    );
    expect(() => planRecording(["gitlab-com", "--authorized", "--group", "g"], gitlabEnv)).toThrow(
      "--out",
    );
    expect(() =>
      planRecording(["bitbucket-cloud", "--authorized", "--workspace", "w", ...out], {}),
    ).toThrow("BITBUCKET_CLOUD_FIXTURE_EMAIL");
    expect(() => planRecording(["bitbucket-cloud", "--authorized", ...out], bitbucketEnv)).toThrow(
      "--workspace",
    );
    expect(() => planRecording(["github"], gitlabEnv)).toThrow("Usage");
    expect(() =>
      planRecording(["gitlab-com", "--authorized", "--workspace", "w", ...out], gitlabEnv),
    ).toThrow("Usage");
    expect(() => planRecording(["gitlab-com", "stray"], gitlabEnv)).toThrow("Usage");
    expect(() => planRecording(["gitlab-com", "--out"], gitlabEnv)).toThrow("--out needs a value");
  });

  test("plans read-only requests for the named scope", () => {
    const gitlab = planRecording(
      ["gitlab-com", "--authorized", "--group", "g", "--project", "g/p", "--out", "x.json"],
      gitlabEnv,
    );
    expect(gitlab.authorization).toBe(`Bearer ${SYNTHETIC_GITLAB_TOKEN}`);
    expect(gitlab.requests.map((request) => request.endpoint)).toEqual([
      "group-projects",
      "project",
      "project-branches",
      "project-protected-branches",
    ]);
    const bitbucket = planRecording(
      ["bitbucket-cloud", "--authorized", "--workspace", "w", "--repository", "r"].concat([
        "--out",
        "x.json",
        "--pages",
        "2",
        "--force",
      ]),
      bitbucketEnv,
    );
    expect(bitbucket.secrets).toEqual([SYNTHETIC_BITBUCKET_EMAIL, SYNTHETIC_BITBUCKET_TOKEN]);
    expect(bitbucket).toMatchObject({ maxPages: 2, overwrite: true });
    expect(bitbucket.requests).toHaveLength(3);
  });

  test("records through the injected transport and reports only sanitized paths", async () => {
    const out = join(directory, "command.json");
    const plan = planRecording(
      ["bitbucket-cloud", "--authorized", "--workspace", "acme-synthetic"].concat([
        "--repository",
        "payments-api",
        "--out",
        out,
      ]),
      bitbucketEnv,
    );
    const seen: Request[] = [];
    // The command asks for pagelen=100; the synthetic transport answers only pagelen=1 with data.
    const lines = await runRecording(plan, syntheticTransport("bitbucket-cloud", seen));
    expect(lines).toEqual([
      "workspace-repositories /2.0/repositories/workspace-1 404",
      "repository /2.0/repositories/workspace-1/repository-1 200",
      "repository-branches /2.0/repositories/workspace-1/repository-1/refs/branches 404",
    ]);
    expect(seen[0]?.headers.get("authorization")).toBe(plan.authorization);
    expectNoPrivateValues(await readFile(out, "utf8"));
    await expect(runRecording(plan, syntheticTransport("bitbucket-cloud"))).rejects.toThrow(
      "pass --force",
    );
  });
});
