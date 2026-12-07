import { expect, mock, test } from "bun:test";

mock.module("$app/forms", () => ({ enhance: () => {} }));
const serverEntry = "svelte/server";
const { render } = (await import(serverEntry)) as {
  render: (component: unknown, options: { props: object }) => { body: string };
};
const { compile } = await import("svelte/compiler");
Bun.plugin({
  name: "route-access-server",
  setup(build) {
    build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => ({
      contents: compile(await Bun.file(path).text(), { filename: path, generate: "server" }).js
        .code,
      loader: "js",
    }));
  },
});
const { default: RouteAccess } = await import("./RouteAccess.svelte");

const source = {
  id: "profile",
  key: "source",
  namespace: "PAGE01",
  sourceProvider: "bitbucket-server",
  sourceApiUrl: "https://bitbucket.test/rest/api/1.0",
};
const data = {
  user: { isActive: true, role: "operator" },
  profiles: [source],
  selectedSource: source.key,
  grants: [],
  destinations: [],
  restriction: null,
};

test("explains an empty compatible target and labels its source edition and host", () => {
  const { body } = render(RouteAccess, {
    props: {
      data: {
        ...data,
        compatibleTargets: [{ id: "ghec", name: "GitHub Enterprise Cloud", empty: true }],
      },
    },
  });
  expect(body).toContain("PAGE01 · Bitbucket Data Center · bitbucket.test");
  expect(body).toContain("GitHub Enterprise Cloud has no organizations yet.");
  expect(body).toContain('href="/setup#target-ghec"');
  expect(body).not.toContain("No GitHub target accepts");
});

test("names the actual source edition only when no target supports it", () => {
  const { body } = render(RouteAccess, { props: { data: { ...data, compatibleTargets: [] } } });
  expect(body).toContain("No GitHub target accepts Bitbucket Data Center sources.");
  expect(body).not.toContain("has no organizations yet");
});
