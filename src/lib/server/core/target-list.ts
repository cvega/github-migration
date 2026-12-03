import { z } from "zod";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { getDb, queryAll } from "./db";
import { getMigrationTargetProfile, getMigrationTargetProfiles } from "./targets";

const row = z.object({ organization: z.string() }).describe("target organization");

export function listedOrganizations(target: MigrationTargetProfile) {
  if (target.organizations.length) return target.organizations;
  return queryAll(
    getDb().query(
      "SELECT organization FROM target_organizations WHERE target_profile_id=? AND target_api_url=? ORDER BY organization",
    ),
    row,
    target.id,
    target.apiUrl,
  ).map(({ organization }) => organization);
}

export function listedTarget<T extends MigrationTargetProfile>(target: T): T {
  return { ...target, organizations: listedOrganizations(target) };
}

export function getListedTarget(id?: string) {
  const target = getMigrationTargetProfile(id);
  return target && listedTarget(target);
}

export function getListedTargets() {
  return getMigrationTargetProfiles().map(listedTarget);
}

export function targetListError(target: MigrationTargetProfile, org: string) {
  return listedOrganizations(target).some((login) => login.toLowerCase() === org.toLowerCase())
    ? null
    : `Target organization '${org}' is not configured for this target.`;
}
