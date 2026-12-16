import { writeFileSync } from "node:fs";
import { hashArchive } from "../../../src/lib/server/migrate/exporters/docker";
import { saveApprovedMapping } from "../../../src/lib/server/migrate/database/identity-mappings.fixture";
// Run in Bun after the isolated Playwright server has bootstrapped its admin.
import { createUser, findUserByUsername } from "../../../src/lib/server/core/auth/users";
import { DOMAIN_STORES } from "../../../src/lib/server/schemas";
import { closeStore, getDb, initStore } from "../../../src/lib/server/core/db";
import { settleProfileInventoryRun } from "../../../src/lib/server/profile/database/inventories";
import { createProfileRun } from "../../../src/lib/server/profile/database/runs";
import { assignGrant, configuredGrantSource } from "../../../src/lib/server/application/self-service/grants";

import { bindOwnedImport, pauseGroupedMapping, saveGroupedImportPlan } from "../../../src/lib/server/migrate/database/grouped-imports";
import { insertMigration } from "../../../src/lib/server/migrate/database/migrations";
import { newMigrationRecord } from "../../../src/lib/server/migrate/migration-record";
import { requireMigrationTargetProfile } from "../../../src/lib/server/core/targets";

const suffix = process.argv[2];
const password = process.env.PORTAL_TEST_PASSWORD;
if (!suffix || !password) throw new Error("Missing test identity");
initStore(".e2e-data/gh-migrate.db", DOMAIN_STORES, { runStartupHooks: false });
const admin = findUserByUsername("e2e-admin");
if (!admin) throw new Error("Missing bootstrap administrator");
const sourceProvider = "bitbucket-server";
const sourceApiUrl = configuredGrantSource(sourceProvider);
const targetOrg = "test-target-org";
const timestamp = "2021-03-01T12:00:00.000Z";
const unavailable = { kind: "unavailable", reason: "not-reported" } as const;
const stopped = process.argv[3] === "stopped-import";
const team = process.argv[3] === "archive-team";
const archive = team || process.argv[3] === "archive-import";
const path = `.e2e-data/export-${suffix}`;
if (archive) writeFileSync(path, "retained archive fixture");
const sha = archive ? await hashArchive(path) : undefined;
const unmapped = archive || process.argv[3] === "unmapped-import";
const review = unmapped || process.argv[3] === "review-import";
const repoName = (tag: string) => (stopped || review) ? `private-${tag}-billing-service-enterprise-migration-platform` : `private-${tag}`;
for (const tag of ["a", "b"]) {
  const username = `portal-${tag}-${suffix}`;
  const namespace = `PORTAL${tag.toUpperCase()}${suffix}`;
  const repo = repoName(tag);
  const { user } = await createUser({ username, role: "operator", password });
  // Configured-target browser workers seed the same SQLite database concurrently.
  getDb().transaction(() => {
    assignGrant(admin.id, user.id, {
      sourceProvider, sourceApiUrl, namespace, targetOrg, targetProfileId: "ghec", canMigrate: tag === "a",
    });
    createProfileRun({ id: username, sourceProvider, sourceApiUrl, org: namespace, nowMs: Date.parse(timestamp) });
    settleProfileInventoryRun(username, {
      version: 1, provider: sourceProvider, sourceApiUrl, namespace, projectCount: {kind: "exact", value: 1},
      projects: [{
        provider: sourceProvider, sourceId: "1", path: `${namespace}/${repo}`, name: repo, visibility: "private",
        archived: false, defaultBranch: "main", lastActivityAt: null, repositorySizeBytes: unavailable,
        storageSizeBytes: unavailable, lfsObjectsSizeBytes: unavailable, packagesSizeBytes: unavailable,
        wikiSizeBytes: unavailable, uploadsSizeBytes: unavailable,
        jobArtifactsSizeBytes: unavailable,
        pipelineArtifactsSizeBytes: unavailable,
        snippetsSizeBytes: unavailable,
        containerRegistrySizeBytes: unavailable,
      }],
    }, 0, Date.parse(timestamp));
    const db = getDb();
    db.query(`INSERT INTO migrations (id, owner_user_id, source_provider, source_api_url, source_org,
      source_repo, target_org, target_repo, state, started_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?)`)
      .run(username, admin.id, sourceProvider, sourceApiUrl, namespace, repo, targetOrg, repo, timestamp, timestamp);
    db.query(`INSERT INTO events (migration_id,event_type,phase,payload,created_at)
      VALUES (?, 'step','IMPORTING_GIT','{"message":"private-provider-diagnostic"}',?)`).run(username, timestamp);
  }).immediate();
}
if (process.argv[3] === "owned-import" || stopped || review) {
  const owner = findUserByUsername(`portal-a-${suffix}`)!;
  const targetProfile = requireMigrationTargetProfile("enterprise");
  const batchId = `owned-import-${suffix}`;
  const targetOrg = "bitbucket-migration-test";
  getDb().transaction(() => {
    const members = ["a", "b"].map(tag => {
      const namespace = `PORTAL${tag.toUpperCase()}${suffix}`;
      assignGrant(admin.id, owner.id, { sourceProvider, sourceApiUrl, namespace, targetOrg, targetProfileId: targetProfile.id, canMigrate: true });
      const migration = newMigrationRecord({ id: `${batchId}-${tag}`, batchId, state: "pending",
        sourceProvider, sourceApiUrl, sourceRepo: `${namespace}/${repoName(tag)}`, targetOrg, targetProfile });
      migration.ownerUserId = owner.id;
      migration.state = "queued";
      migration.requestOptions = JSON.stringify({targetProfileId: targetProfile.id, targetOrg, targetRepo: migration.targetRepo});
      insertMigration(migration);
      return migration;
    });
    bindOwnedImport(members);
    saveGroupedImportPlan(batchId, [members.map(m => m.id)]);
    if (stopped) {
      getDb().query("UPDATE migrations SET state='failed' WHERE batch_id=?").run(batchId);
      getDb().query(`INSERT INTO ghes_import_jobs(id,migration_id,phase,archive_path,created_at,updated_at)
        VALUES (?,?,'failed','checked-export','now','now')`).run(`export-${suffix}`, members[0]!.id);
      getDb().query("UPDATE migration_batch_items SET archive_missing=(import_position=1) WHERE batch_id=?").run(batchId);
    }
    if (review) {
      getDb().query("UPDATE migrations SET pipeline_step='source_export' WHERE id=?").run(members[0]!.id);
      const key = JSON.stringify([sourceApiUrl,`private-review-user-${suffix}`]);
      if (!unmapped) saveApprovedMapping({targetApiUrl:targetProfile.apiUrl,targetOrg,sourceKind:"ghe-migrator:bitbucket-server",sourceIdentity:key,targetLogin:"approved-person"});
      if (archive) {
        const person = {sourceIdentity:key, displayName:"Private",login:`private-review-user-${suffix}`,sourceState:"active"};
        getDb().query("UPDATE profile_source_inventory_projects SET identities=? WHERE run_id IN (?,?)")
          .run(JSON.stringify({people:{kind:"exact",records:[person]},teams:{kind:"exact",records:[]}}),`portal-a-${suffix}`,`portal-b-${suffix}`);
        getDb().query("UPDATE migrations SET state='running' WHERE batch_id=?").run(batchId);
        getDb().query(`INSERT INTO ghes_import_jobs(id,migration_id,phase,archive_path,archive_sha256,created_at,updated_at)
          VALUES (?,?,'archive_ready',?,?,'now','now')`).run(`review-${suffix}`,members[0]!.id,path,sha!);
        const identities = [{kind:"user" as const,key}];
        pauseGroupedMapping(members[0]!.id,null,"Review",team ? [...identities,{kind:"team",key}] : identities,false,sha);
      } else {
        getDb().query("UPDATE migrations SET state='reconciliation_required' WHERE batch_id=?").run(batchId);
        getDb().query(`INSERT INTO ghes_import_jobs(id,migration_id,phase,archive_path,archive_sha256,review_identities,created_at,updated_at)
          VALUES (?,?,'archive_review','kept-export','sha',?,'now','now')`).run(`review-${suffix}`,members[0]!.id,JSON.stringify([{kind:"user",key}]));
      }
    }
    if (stopped || review) {
      // Occupy the appliance slot so the browser can verify the queued restart offline.
      getDb().query(`INSERT INTO migrations(id,source_api_url,source_org,source_repo,target_org,target_repo,target_platform,state,started_at)
        VALUES (?,'https://bitbucket.invalid','TEST','busy','dest','busy','ghes','running','now')`).run(`busy-${suffix}`);
    }
  }).immediate();
}
closeStore();
