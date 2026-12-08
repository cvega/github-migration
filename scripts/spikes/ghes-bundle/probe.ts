// Run with Bun, a private LAB directory, and the disposable appliance's dev environment.

import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { getGhesTargetConnectionConfig } from "../../../src/lib/server/core/ghes-target";
import { GhesSshClient } from "../../../src/lib/server/migrate/ghes/ssh";

import { approvedTarget } from "./target";

const e = process.env;
const lab = e.LAB!;
const base = approvedTarget();
const [action = "", mode = "", provider = "", index = ""] = process.argv.slice(2);
if (!["single", "bundled"].includes(mode)) throw Error("Unexpected organization");
const org = `bundle-spike-${mode}`;
const token = e.GHES_TARGET_TOKEN!;
Object.assign(e, {
  GHES_TARGET_API_URL: `${base}/api/v3`,
  GHES_TARGET_ADMIN_PAT: token,
  GHES_TARGET_ADMIN_USERNAME: e.GHES_TARGET_USERNAME,
});
const connection = getGhesTargetConnectionConfig();
const ssh = new GhesSshClient(connection);
const marker = join(lab, `${org}.id`);
async function api(path: string, method = "GET", data?: object) {
  const r = await fetch(`${base}/api/v3/${path}`, {
    method,
    redirect: "error",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function owned() {
  const r = await api(`orgs/${org}`);
  if (
    r.status !== 200 ||
    r.body.login !== org ||
    String(r.body.id) !== readFileSync(marker, "utf8")
  )
    throw Error("Ownership check failed");
}
async function main() {
  if (action === "create") {
    if (existsSync(marker) || (await api(`orgs/${org}`)).status !== 404)
      throw Error("Organization is already present");
    const r = await api("admin/organizations", "POST", {
      login: org,
      admin: e.GHES_TARGET_USERNAME,
    });
    if (r.status !== 201 || r.body.login !== org) throw Error(`Create returned ${r.status}`);
    writeFileSync(marker, String(r.body.id), { flag: "wx", mode: 0o600 });
    return;
  }
  await owned();
  if (action === "cleanup") {
    const r = await api(`orgs/${org}`, "DELETE");
    console.log("delete", r.status);
    return;
  }
  if (!["bitbucket", "gitlab"].includes(provider) || !/^([1-5]|bundle)$/.test(index))
    throw Error("Invalid archive");
  const dir = join(lab, provider, index);
  const collision = e.SPIKE_COLLISION === "1";
  if (collision && (mode !== "bundled" || index !== "bundle"))
    throw Error("Wrong collision target");
  const dest = (name: string) => (collision ? `collision-${name}` : name);
  const key = join(dir, collision ? "collision" : mode);
  const names = readFileSync(join(dir, "selection.csv"), "utf8")
    .trim()
    .split("\n")
    .map((v) => v.split(",")[1]);
  const repos = await api(`orgs/${org}/repos?per_page=100`);
  if (repos.status !== 200) throw Error("Repository list unavailable");
  const hit = names.filter((n) => repos.body.some((r: { name: string }) => r.name === dest(n!)));
  console.log("present before", hit.length);
  const file = `${key}.guid`;
  if (action === "collision") {
    if (!collision || hit.length) throw Error("Unexpected collision state");
    await owned();
    const r = await api(`orgs/${org}/repos`, "POST", { name: dest(names[0]!), private: true });
    if (r.status !== 201) throw Error("Collision fixture creation failed");
    writeFileSync(`${key}.repoid`, String(r.body.id), { flag: "wx" });
    return;
  }
  if (
    action === "import" &&
    (!collision
      ? hit.length !== 0
      : hit.length !== 1 ||
        !repos.body.some(
          (r: { name: string; id: number }) =>
            r.name === dest(names[0]!) && String(r.id) === readFileSync(`${key}.repoid`, "utf8"),
        ))
  )
    throw Error("Unexpected existing repository");
  await ssh.connect();
  async function timed<T>(label: string, op: () => Promise<T>) {
    const t = Date.now();
    try {
      return await op();
    } catch (error) {
      const reason = String(error);
      const evidence = [
        "already exists",
        "conflict",
        "duplicate",
        "failed",
        "timeout",
        "connection",
      ].filter((word) => reason.toLowerCase().includes(word));
      console.log("Command returned an error", label, evidence);
      throw error;
    } finally {
      console.log(label, Date.now() - t);
    }
  }
  let guid: string;
  if (action === "prepare") {
    if (existsSync(file) || existsSync(`${key}.path`)) throw Error("Preparation already attempted");
    const local = join(dir, `${randomUUID()}.tar.gz`);
    copyFileSync(join(dir, `${provider}-${index}.tar.gz`), local);
    writeFileSync(`${key}.path`, ssh.remoteArchivePath(local), { flag: "wx" });
    await owned();
    const remote = await timed("upload", () => ssh.uploadArchive(local));
    await owned();
    guid = await timed("prepare", () => ssh.prepare(remote));
    writeFileSync(file, guid, { flag: "wx" });
    const size = Bun.spawn(["bun", "scripts/spikes/ghes-bundle/space.ts", guid, remote], {
      stdout: "pipe",
      stderr: "ignore",
    });
    writeFileSync(`${key}.space`, await new Response(size.stdout).text());
    await size.exited;
  } else guid = readFileSync(file, "utf8");
  if (action === "observe-collision") {
    if (!collision || !existsSync(`${key}.attempt`)) throw Error("No recorded collision attempt");
    if (readFileSync(`${key}.attempt`, "utf8") !== guid) throw Error("GUID mismatch");
    const audit = await timed("inspect saved records", () => ssh.mappingRecords(guid, true));
    writeFileSync(`${key}.after`, audit.stdout);
    const rows = parse<{ model_name: string; state: string }>(audit.stdout, {
      columns: true,
      skip_empty_lines: true,
    });
    console.log(
      "Repository states",
      rows.filter((r) => r.model_name === "repository").map((r) => r.state),
    );
    return;
  }
  if (action === "repair-collision") {
    if (
      !collision ||
      readFileSync(`${key}.attempt`, "utf8") !== guid ||
      existsSync(`${key}.repair`)
    )
      throw Error("Unexpected recovery state");
    const original = dest(names[0]!);
    const alternative = `resolved-${original}`;
    const occupied = await api(`repos/${org}/${original}`);
    if (
      hit.length !== 1 ||
      hit[0] !== names[0] ||
      occupied.status !== 200 ||
      String(occupied.body.id) !== readFileSync(`${key}.repoid`, "utf8")
    )
      throw Error("Unexpected occupied repository");
    if ((await api(`repos/${org}/${alternative}`)).status !== 404)
      throw Error("Alternate name already exists");
    type Row = { model_name: string; source_url: string; target_url: string; state: string };
    const current = parse<Row>(readFileSync(`${key}.after`, "utf8"), { columns: true }).filter(
      (r) => r.model_name === "repository",
    );
    if (
      current.length !== 5 ||
      !names.every((n) =>
        current.some(
          (r) =>
            r.target_url === `${base}/${org}/${dest(n!)}` && ["import", "rename"].includes(r.state),
        ),
      )
    )
      throw Error("Previously imported repository or unexpected target");
    const [item] = parse<Row>(readFileSync(`${key}.post-map`, "utf8"), { columns: true });
    if (
      item?.target_url !== `${base}/${org}/${original}` ||
      !current.some((r) => r.source_url === item.source_url && r.target_url === item.target_url)
    )
      throw Error("Unrecognized conflict");
    const csv = stringify(
      [
        {
          model_name: "repository",
          source_url: item.source_url,
          target_url: `${base}/${org}/${alternative}`,
          recommended_action: "rename",
        },
      ],
      { header: true },
    );
    await owned();
    await timed("repair map", () => ssh.map(guid, csv));
    const remaining = await timed("repair conflicts", () => ssh.conflicts(guid));
    if (parse(remaining.stdout, { columns: true, skip_empty_lines: true }).length)
      throw Error("Remaining conflict");
    await owned();
    writeFileSync(`${key}.repair`, guid, { flag: "wx" });
    await timed("repair import", () => ssh.import(readFileSync(`${key}.path`, "utf8"), guid));
    const audit = await timed("repair audit", () => ssh.auditFailures(guid));
    writeFileSync(`${key}.repair-audit`, audit.stdout);
    if (parse(audit.stdout, { columns: true, skip_empty_lines: true }).length)
      throw Error("Failed records after repair");
    await owned();
    await timed("repair unlock", () => ssh.unlock(guid));
    return;
  }
  if (action === "remove-upload") {
    await owned();
    await ssh.removeArchive(readFileSync(`${key}.path`, "utf8"));
    return;
  }
  if (action !== "import" || !existsSync(`${key}.records`)) {
    const conflicts = await timed("conflicts", () => ssh.conflicts(guid));
    const records = await ssh.mappingRecords(guid, true);
    for (const [kind, csv] of [
      ["conflicts", conflicts.stdout],
      ["records", records.stdout],
    ] as const) {
      writeFileSync(`${key}.${kind}`, csv);
      const rows = parse<Record<string, string>>(csv, { columns: true, skip_empty_lines: true });
      console.log(
        kind,
        rows.reduce<Record<string, number>>((s, r) => {
          const k = `${r.model_name}/${r.recommended_action || r.state}`;
          s[k] = (s[k] || 0) + 1;
          return s;
        }, {}),
      );
    }
  }
  if (action !== "import") return;
  const rows = parse<{ model_name: string; source_url: string }>(
    readFileSync(`${key}.records`, "utf8"),
    {
      columns: true,
      skip_empty_lines: true,
    },
  );
  // Added after the personal-namespace experiment landed outside its intended organization.
  if (!rows.some((row) => row.model_name === "organization"))
    throw Error("An organization-owned archive is required");
  const mapping: Record<string, string>[] = [];
  for (const r of rows) {
    let target_url: string, recommended_action: string;
    if (r.model_name === "repository") {
      const name = r.source_url.split("/").pop();
      if (!name || !names.includes(name)) throw Error("Unexpected repository");
      target_url = `${base}/${org}/${dest(name)}`;
      recommended_action = "rename";
    } else if (r.model_name === "organization") {
      target_url = `${base}/${org}`;
      recommended_action = "map";
    } else if (r.model_name === "user") {
      target_url = `${base}/${e.GHES_TARGET_USERNAME}`;
      recommended_action = "map";
    } else if (r.model_name === "team") {
      const slug = `spike-${provider}-${Bun.hash(r.source_url).toString(16)}`;
      const existing = await api(`orgs/${org}/teams/${slug}`);
      if (existing.status === 404) {
        await owned();
        const r = await api(`orgs/${org}/teams`, "POST", { name: slug });
        if (r.status !== 201) throw Error(`Team create ${r.status}`);
      } else if (existing.status !== 200) throw Error("Cannot verify team");
      target_url = `${base}/orgs/${org}/teams/${slug}`;
      recommended_action = "merge";
    } else throw Error("Unexpected record kind");
    mapping.push({
      model_name: r.model_name,
      source_url: r.source_url,
      target_url,
      recommended_action,
    });
  }
  if (mapping.filter((x) => x.model_name === "repository").length !== names.length)
    throw Error("Incomplete prepared set");
  if (existsSync(`${key}.attempt`)) throw Error("Import already attempted");
  await owned();
  await timed("map", () => ssh.map(guid, stringify(mapping, { header: true })));
  const remaining = await timed("post-map conflicts", () => ssh.conflicts(guid));
  writeFileSync(`${key}.post-map`, remaining.stdout);
  const outstanding = parse<{ model_name: string; source_url: string; target_url: string }>(
    remaining.stdout,
    { columns: true, skip_empty_lines: true },
  );
  // The failure experiment may submit only its one deliberately occupied repository.
  const expectedCollision =
    collision &&
    outstanding.length === 1 &&
    outstanding[0]?.model_name === "repository" &&
    outstanding[0].target_url === `${base}/${org}/${dest(names[0]!)}` &&
    mapping.some(
      (row) =>
        row.model_name === "repository" &&
        row.source_url === outstanding[0]?.source_url &&
        row.target_url === outstanding[0]?.target_url,
    );
  if (outstanding.length && !expectedCollision) throw Error("Outstanding conflicts");
  if (expectedCollision) {
    await owned();
    const existing = await api(`repos/${org}/${dest(names[0]!)}`);
    if (
      existing.status !== 200 ||
      String(existing.body.id) !== readFileSync(`${key}.repoid`, "utf8")
    )
      throw Error("Collision target changed");
  }
  writeFileSync(`${key}.attempt`, guid, { flag: "wx" });
  await owned();
  let failed = false;
  try {
    await timed("import", () => ssh.import(readFileSync(`${key}.path`, "utf8"), guid));
  } catch {
    failed = true;
  }
  const audit = await timed("audit", () => ssh.auditFailures(guid));
  writeFileSync(`${key}.audit`, audit.stdout);
  console.log(
    "import error",
    failed,
    "audit failures",
    parse(audit.stdout, { columns: true, skip_empty_lines: true }).length,
  );
  if (failed || parse(audit.stdout, { columns: true, skip_empty_lines: true }).length)
    throw Error("Import requires reconciliation");
  await owned();
  await timed("unlock", () => ssh.unlock(guid));
}
try {
  await main();
} catch (_err) {
  console.error(
    "Operation failed; inspect the current GUID and observed repository state before proceeding",
  );
  process.exitCode = 1;
} finally {
  ssh.disconnect();
}
