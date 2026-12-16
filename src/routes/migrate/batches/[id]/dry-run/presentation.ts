import { shareMessages } from "$lib/migrate/batch-import-preview";
import type { PageData } from "./$types";

type Repository = PageData["repositories"][number];

function mappingReasons(kind: "people" | "teams", observation: Repository["teams"]) {
  const reasons = [];
  if (observation.missing)
    reasons.push(
      `${observation.coverage === "at-least" ? "At least " : ""}${observation.missing} ${kind === "people" && observation.missing === 1 ? "person" : kind === "teams" && observation.missing === 1 ? "team" : kind} to map`,
    );
  if (observation.coverage !== "exact")
    reasons.push(
      `${kind === "people" ? "People" : "Team"} inventory ${observation.coverage === "unavailable" ? "unavailable" : "incomplete"}`,
    );
  return reasons;
}

function repositoryResult(row: Repository) {
  const reasons = [];
  if (row.source === "unreadable") reasons.push("Source repository cannot be read");
  if (row.source === "unavailable") reasons.push("Source access check unavailable");
  if (row.targetName === "taken") reasons.push("Name taken on GHES");
  if (row.targetName === "unavailable") reasons.push("Target name check unavailable");
  if (row.visibility === "disallowed")
    reasons.push("Source visibility incompatible with the requested visibility or target policy");
  if (row.visibility === "unavailable") reasons.push("Source visibility unavailable");
  if (row.people.lookupUnavailable) reasons.push("People lookup unavailable");
  reasons.push(...mappingReasons("teams", row.teams), ...mappingReasons("people", row.people));
  if (row.shareAccess && row.shareAccess !== "limited")
    reasons.push(shareMessages[row.shareAccess]);
  if (row.exportSizeUnknown) reasons.push("Profiled export size unavailable");
  return { ...row, reasons };
}

export function resultGroups(data: Pick<PageData, "imports" | "repositories">) {
  const rows = data.repositories.map(repositoryResult);
  const byTarget = new Map(rows.map((row) => [row.targetRepo, row]));
  const groups = data.imports?.map((names) => names.map((name) => byTarget.get(name)!)) ?? [rows];
  return groups
    .map((members, index) => {
      const problems = members.filter((row) => row.status !== "ready");
      const peopleOnly =
        problems.length > 0 &&
        problems.every((row) => row.people.missing && row.reasons.length === 1);
      return { number: index + 1, members, problems, peopleOnly };
    })
    .sort(
      (a, b) =>
        Number(!a.problems.length) - Number(!b.problems.length) ||
        Number(a.peopleOnly) - Number(b.peopleOnly),
    );
}
