import { expect, test } from "bun:test";
import { missingTeamGrants } from "./bitbucket-grants";

const project = "https://bb.example/projects/P";
const first = `${project}/repos/one`;
const second = `${project}/repos/two`;
const team = {
  name: "readers",
  organization: project,
  permissions: [{ repository: first, access: "pull" }],
};
const observed = new Map([
  [first, "pull"],
  [second, "pull"],
] as const);

test("grouped project readers export omits only the second repository grant", () => {
  expect(missingTeamGrants(team, project, "readers", observed)).toEqual([
    { repository: second, permission: "pull" },
  ]);
});

test.each([
  { ...team, name: "other" },
  { ...team, organization: project + "-other" },
  { ...team, permissions: null },
  { ...team, permissions: [{ repository: first, access: "push" }] },
  { ...team, permissions: [{ repository: project + "/repos/elsewhere", access: "pull" }] },
  { ...team, permissions: [...team.permissions, ...team.permissions] },
  { ...team, permissions: [...team.permissions, { repository: second, access: "pull" }] },
])("records no missing grant for a complete or inconsistent team record", (raw) => {
  expect(missingTeamGrants(raw, project, "readers", observed)).toEqual([]);
});
