import type { SourceProvider } from "$lib/source/types";
import { getMigrationExecutor } from "$lib/source-provider";
import { TARGET_PLATFORMS, type TargetPlatform } from "$lib/target-platform";

export { TARGET_PLATFORMS, type TargetPlatform } from "$lib/target-platform";

export interface MigrationTargetProfile {
  id: string;
  platform: TargetPlatform;
  displayName: string;
  apiUrl: string;
  webUrl: string;
  organizations: string[];
}

export const DEFAULT_TARGET_PROFILE_ID = "ghec";

const TARGET_PLATFORM_PRESENTATION: Record<
  TargetPlatform,
  { label: string; displayName: string; icon: "mark-github" }
> = {
  ghec: { label: "GHEC", displayName: "GitHub Enterprise Cloud", icon: "mark-github" },
  ghes: { label: "GHES", displayName: "GitHub Enterprise Server", icon: "mark-github" },
};

export const UNVERIFIED_ROUTE_NOTICE = "This route has not been verified end to end.";

export function isTargetPlatform(value: unknown): value is TargetPlatform {
  return TARGET_PLATFORMS.includes(value as TargetPlatform);
}

export function getTargetPlatformPresentation(targetPlatform: TargetPlatform) {
  return TARGET_PLATFORM_PRESENTATION[targetPlatform];
}

export function supportsMigrationTarget(
  sourceProvider: SourceProvider,
  targetPlatform: TargetPlatform,
  sourceApiUrl?: string,
): boolean {
  return getMigrationExecutor(sourceProvider, targetPlatform, sourceApiUrl) !== null;
}
