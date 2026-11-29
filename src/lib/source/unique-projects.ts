import type { z } from "zod";

/**
 * Returns a per-project check that reports a Zod issue when a project repeats
 * an earlier sourceId or path. `pathKey` lets providers with case-insensitive
 * paths compare canonical forms.
 */
export function createUniqueProjectCheck(
  context: z.RefinementCtx,
  pathKey: (path: string) => string = (path) => path,
): (project: { sourceId: string; path: string }, index: number) => void {
  const sourceIds = new Set<string>();
  const paths = new Set<string>();
  return (project, index) => {
    const key = pathKey(project.path);
    if (sourceIds.has(project.sourceId) || paths.has(key)) {
      context.addIssue({
        code: "custom",
        path: ["projects", index],
        message: "must have a unique sourceId and path",
      });
    }
    sourceIds.add(project.sourceId);
    paths.add(key);
  };
}
