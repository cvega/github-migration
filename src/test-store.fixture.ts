import { getDb, initStore } from "$lib/server/core/db";
import { DOMAIN_STORES } from "$lib/server/schemas";

/** Offline workflows that consume evidence across domains use the production schema. */
export function openTestStore() {
  initStore(":memory:", DOMAIN_STORES);
}

export function seedBitbucketGrantProfile(
  api: string,
  project: string,
  completed: string,
  grants: Record<string, unknown>,
) {
  const db = getDb();
  db.run(
    `INSERT INTO profile_runs(id,source_provider,source_api_url,org,state,started_at,completed_at)
    VALUES ('profile','bitbucket-server',?,?,'completed',?,?)`,
    [api, project, completed, completed],
  );
  db.run(
    "INSERT INTO profile_source_inventories(run_id,project_count,summary,fetched_at) VALUES ('profile','{}','{}',?)",
    [completed],
  );
  for (const [position, [repo, teamGrants]] of Object.entries(grants).entries()) {
    const identities = {
      teamGrants,
      teams: { kind: "unavailable", reason: "not-reported" },
      people: { kind: "unavailable", reason: "not-reported" },
    };
    db.run("INSERT INTO profile_source_inventory_projects VALUES ('profile',?,?,?,?,?)", [
      position,
      JSON.stringify(identities),
      repo,
      `${project}/${repo}`,
      "{}",
    ]);
  }
}
