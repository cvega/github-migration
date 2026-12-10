import { expect, test } from "bun:test";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { readCreatedTeam } from "./created-team";

test.each(["complete", "conflict", "missing permission"])(
  "created team REST evidence: %s",
  async (scenario) => {
    const config = {
      siteAdminToken: "fixture",
      profile: { apiUrl: "https://ghes.example/api/v3" },
    } as GhesTargetConnectionConfig;
    const read = readCreatedTeam(config, "target", "dev", undefined, {
      async fetch(request) {
        const url = new URL(request instanceof Request ? request.url : request.toString());
        const root = "/api/v3/orgs/target/teams/dev";
        if (url.pathname === root)
          return Response.json({ slug: "dev", organization: { login: "target" } });
        if (url.pathname === root + "/members") {
          if (scenario === "conflict") return Response.json({}, { status: 409 });
          if (url.searchParams.get("role") === "maintainer") return Response.json([]);
          if (url.searchParams.get("page") === "2") return Response.json([{ login: "second" }]);
          url.searchParams.set("page", "2");
          return Response.json([{ login: "first" }], {
            headers: { link: `<${url.href}>; rel="next"` },
          });
        }
        if (url.pathname === root + "/repos")
          return Response.json([
            {
              full_name: "target/project",
              permissions:
                scenario === "missing permission"
                  ? {}
                  : { pull: true, triage: true, push: true, maintain: false, admin: false },
            },
          ]);
        return Response.json({}, { status: 404 });
      },
    });

    if (scenario === "complete")
      expect(await read).toEqual({
        org: "target",
        slug: "dev",
        members: ["member/first", "member/second"],
        repositories: ["target/project/push"],
      });
    else await expect(read).rejects.toThrow();
  },
);
