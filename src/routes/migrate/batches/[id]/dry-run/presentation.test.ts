import { expect, test } from "bun:test";
import { resultGroups } from "./presentation";

test("unplanned repositories retain every known problem and incomplete observation", () => {
  const [group] = resultGroups({
    imports: null,
    repositories: [
      {
        sourceRepo: "platform/tools",
        exportSizeUnknown: true,
        targetRepo: "tools",
        source: "unreadable",
        targetName: "taken",
        visibility: "disallowed",
        status: "blocked",
        people: { missing: 1, coverage: "at-least", lookupUnavailable: true },
        teams: { missing: null, coverage: "unavailable" },
      },
    ],
  });
  expect(group?.peopleOnly).toBe(false);
  expect(group?.problems[0]?.reasons).toEqual([
    "Source repository cannot be read",
    "Name taken on GHES",
    "Source visibility incompatible with the requested visibility or target policy",
    "People lookup unavailable",
    "Team inventory unavailable",
    "At least 1 person to map",
    "People inventory incomplete",
    "Profiled export size unavailable",
  ]);
});
