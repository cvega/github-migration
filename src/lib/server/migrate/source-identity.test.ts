import { expect, test } from "bun:test";
import { mappingKey } from "$lib/source/mapping-key";
import { gitlabArchiveBase } from "./ghes/mapping";
import { reportedKey } from "./source-identity";

test("matches public GitLab exporter names only within their admitted source", () => {
  const api = "https://internal/api/v4";
  const csv =
    "model_name,source_url,target_url,state\nrepository,https://public/gitlab/eng/repo,,exported\n";
  const base = gitlabArchiveBase(csv, "eng", "repo");
  expect(base).toBe("https://public/gitlab");
  expect(reportedKey("ghe-migrator:gitlab", api, `${base}/users/ana`, base)).toBe(
    mappingKey(api, "ana"),
  );
  expect(reportedKey("ghe-migrator:gitlab", api, "https://other/users/ana", base)).toBeNull();
  expect(
    reportedKey("ghe-migrator:gitlab", api, `${base}/users/ana?token=secret`, base),
  ).toBeNull();
  expect(
    reportedKey("ghe-migrator:gitlab:team", api, `${base}/groups/eng/teams/developers`, base),
  ).toBe(mappingKey(api, "eng/teams/developers"));
});
test("a Bitbucket DC group maps across projects only on its own source", () => {
  const api = "https://bitbucket/context/rest/api/1.0";
  for (const project of ["A", "B"])
    expect(
      reportedKey(
        "ghe-migrator:bitbucket-server:team",
        api,
        `https://bitbucket/admin/groups/view?name=Release%20Engineers#${project}`,
      ),
    ).toBe(mappingKey(api, "Release Engineers"));
  expect(mappingKey(api, "Release Engineers")).not.toBe(
    mappingKey("https://other/rest/api/1.0", "Release Engineers"),
  );
});
