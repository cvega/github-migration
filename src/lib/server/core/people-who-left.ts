import { z } from "zod";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { getDb, queryOne } from "./db";

type Target = Pick<MigrationTargetProfile, "id" | "apiUrl">;
const policy = z.enum(["suspended", "ghost"]);
const stored = z.object({ policy }).describe("people who left policy");

export function peopleWhoLeftPolicy(target: Target) {
  return (
    queryOne(
      getDb().query(
        "SELECT policy FROM target_people_who_left WHERE target_profile_id=? AND target_api_url=?",
      ),
      stored,
      target.id,
      target.apiUrl,
    )?.policy ?? null
  );
}

export function savePeopleWhoLeftPolicy(target: Target, input: FormDataEntryValue | null) {
  const parsed = policy.safeParse(input);
  if (!parsed.success) return false;
  getDb()
    .query(
      "INSERT OR REPLACE INTO target_people_who_left (target_profile_id,target_api_url,policy) VALUES (?,?,?)",
    )
    .run(target.id, target.apiUrl, parsed.data);
  return true;
}
