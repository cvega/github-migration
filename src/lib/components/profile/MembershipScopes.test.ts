import { describe, expect, test } from "bun:test";
import type { GitLabMembershipScope } from "$lib/source/gitlab-metrics/members.metric";

// Bun cannot import .svelte files; compile on load for server rendering.
// The dependency-cycle gate cannot resolve this specifier statically.
const serverEntry = "svelte/server";
const { render } = (await import(serverEntry)) as {
  render: (component: unknown, options: { props: object }) => { body: string };
};
const { compile } = await import("svelte/compiler");
Bun.plugin({
  name: "svelte-server",
  setup(build) {
    build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => ({
      contents: compile(await Bun.file(path).text(), { filename: path, generate: "server" }).js
        .code,
      loader: "js",
    }));
  },
});
const { default: MembershipScopes } = await import("./MembershipScopes.svelte");

const base = {
  provider: "gitlab",
  endpointFamily: "members",
  collectedAt: "2026-01-01T00:00:00Z",
} as const;
const scope = (
  path: string,
  direct: GitLabMembershipScope["direct"]["observation"],
): GitLabMembershipScope => ({
  kind: "group",
  path,
  direct: { ...base, observation: direct },
  effective: {
    ...base,
    observation: { kind: "at-least", value: 1200, reason: "item-cap", scope: path },
  },
});

describe("MembershipScopes", () => {
  test("renders scope rows, observation kinds, omitted note, footnote and close button", () => {
    const { body } = render(MembershipScopes, {
      props: {
        scopes: [
          scope("acme/platform", {
            kind: "exact",
            value: 7,
            basis: "reported",
            scope: "acme/platform",
          }),
          scope("acme/hidden", { kind: "unavailable", reason: "forbidden", scope: "acme/hidden" }),
        ],
        omitted: 2,
        onclose: () => {},
      },
    });
    for (const text of [
      "Scope",
      "Kind",
      "Direct members",
      "With inherited access",
      "acme/platform",
      "At least 1,200",
      "Unavailable (forbidden)",
      "2 further scopes were collected",
    ]) {
      expect(body).toContain(text);
    }
    expect(body).toContain(
      "Counts don't add up across scopes. Group access doesn't migrate: grant it again with GitHub teams after import.",
    );
    expect(body).toMatch(/<button[^>]*aria-label="Close membership by scope"/);
  });

  test("omits the omitted note when nothing was left out", () => {
    const { body } = render(MembershipScopes, { props: { scopes: [], onclose: () => {} } });
    expect(body).not.toContain("further");
  });
});
