import { expect, test } from "bun:test";
import { BitbucketCloudDiscovery } from "./cloud-discovery";

const endpoint = "https://api.bitbucket.org/2.0/repositories/example-workspace";
const connection = {
  workspace: "example-workspace",
  email: "fixture@example.invalid",
  apiToken: "local-test",
  expiresAt: 2_000,
};

test("prepares only GET requests for one workspace and verifies expiry on every page", () => {
  const discovery = new BitbucketCloudDiscovery(connection);
  const first = discovery.request(connection.workspace, undefined, 1_000);
  expect(first.url).toBe(endpoint);
  expect(first.method).toBe("GET");
  expect(first.redirect).toBe("error");
  expect(first.headers.get("Authorization")).toBe(
    `Basic ${btoa("fixture@example.invalid:local-test")}`,
  );
  expect(JSON.stringify(discovery)).toBe("{}");
  const next = `${endpoint}?page=opaque`;
  expect(() => discovery.request(connection.workspace, next, 2_000)).toThrow("expired");
  expect(discovery.request(connection.workspace, next, 1_999).url).toBe(next);
  expect(() => discovery.request(connection.workspace, next, 1_999)).toThrow("repeated");
});

test("rejects unscoped credential use and unsafe pagination before preparing a request", () => {
  const discovery = new BitbucketCloudDiscovery(connection);
  expect(() => discovery.request("other", undefined, 1)).toThrow("workspace");
  for (const url of [
    endpoint.replace("https:", "http:"),
    endpoint.replace(".org/", ".org.example/"),
    endpoint.replace(".org/", ".org:444/"),
    endpoint.replace("//", "//user@"),
    `${endpoint}/repo`,
    `${endpoint}#fragment`,
    endpoint.replace(connection.workspace, "other"),
    "relative",
  ]) {
    expect(() => discovery.request(connection.workspace, url, 1)).toThrow("pagination link");
  }
});

test("requires scoped credentials and a known finite expiry", () => {
  for (const overrides of [
    { workspace: "../other" },
    { workspace: "" },
    { email: "a:b@example.invalid" },
    { apiToken: "" },
    { expiresAt: Number.NaN },
  ]) {
    expect(() => new BitbucketCloudDiscovery({ ...connection, ...overrides })).toThrow(
      "configuration",
    );
  }
});

test("caps a traversal even when every continuation link is distinct", () => {
  const discovery = new BitbucketCloudDiscovery(connection);
  for (let page = 0; page < 1_000; page++) {
    discovery.request(connection.workspace, `${endpoint}?page=${page}`, 1);
  }
  expect(() => discovery.request(connection.workspace, `${endpoint}?page=1000`, 1)).toThrow(
    "page limit",
  );
});
