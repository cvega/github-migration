import { getSourceProviderAdapter } from "$lib/source-provider";
import { findMissingProfileProjectPaths } from "./database/repos";
import { findRepositoriesAwaitingAnalysis } from "./database/repository-analysis-runs";
import type { ProfileRun } from "./types";

export function profileSelectionError(
  run: Pick<ProfileRun, "id" | "sourceProvider">,
  paths: readonly string[],
  inventory = { findMissingProfileProjectPaths, findRepositoriesAwaitingAnalysis },
): string | null {
  const [missing] = inventory.findMissingProfileProjectPaths(run.id, paths);
  if (missing) return `Repository '${missing}' is not part of the profile run`;
  if (getSourceProviderAdapter(run.sourceProvider).profileFeatures.repositoryAnalysis) {
    const [flagged] = inventory.findRepositoriesAwaitingAnalysis(run.id, paths);
    if (flagged) return `Repository '${flagged}' requires successful Git analysis`;
  }
  return null;
}
