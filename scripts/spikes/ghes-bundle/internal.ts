import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const e = process.env,
  base = "https://gitlab.test",
  lab = e.LAB!,
  marker = `${lab}/internal-project.json`;
if (e.GITLAB_SOURCE_URL !== base) throw Error("Wrong source");
const ca = await Bun.file(e.SOURCE_CA_BUNDLE!).text();
async function api(path: string, method = "GET", body?: object) {
  const r = await fetch(`${base}/api/v4/${path}`, {
    method,
    redirect: "error",
    tls: { ca },
    headers: { "PRIVATE-TOKEN": e.GITLAB_SOURCE_TOKEN!, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
if (process.argv[2] === "create") {
  if (existsSync(marker)) throw Error("Fixture already recorded");
  const me = await api("user");
  if (me.status !== 200) throw Error("Cannot verify namespace");
  const name = `bundle-spike-${randomUUID()}`,
    full = `${me.body.username}/${name}`;
  if ((await api(`projects/${encodeURIComponent(full)}`)).status !== 404)
    throw Error("Fixture exists");
  const res = await api("projects", "POST", {
    name,
    path: name,
    visibility: "internal",
    initialize_with_readme: true,
  });
  console.log("fixture create", res.status);
  if (res.status !== 201 || res.body.path_with_namespace !== full)
    throw Error("Fixture create failed");
  writeFileSync(marker, JSON.stringify({ id: res.body.id, full }), { flag: "wx", mode: 0o600 });
  console.log("source visibility", res.body.visibility);
  writeFileSync(`${lab}/internal.csv`, `${me.body.username},${name}\n`);
} else if (process.argv[2] === "remove") {
  const { id, full } = JSON.parse(readFileSync(marker, "utf8"));
  const project = await api(`projects/${id}`);
  if (project.status !== 200 || project.body.path_with_namespace !== full)
    throw Error("Fixture mismatch");
  console.log("fixture delete", (await api(`projects/${id}`, "DELETE")).status);
} else if (process.argv[2] === "purge") {
  const { id, full } = JSON.parse(readFileSync(marker, "utf8"));
  const project = await api(`projects/${id}`);
  if (project.status === 404) {
    console.log("fixture absent");
    process.exit(0);
  }
  const renamed = `${full}-deletion_scheduled-${id}`;
  if (
    project.status !== 200 ||
    project.body.id !== id ||
    project.body.path_with_namespace !== renamed ||
    !project.body.marked_for_deletion_on
  )
    throw Error("Expected scheduled fixture");
  console.log(
    "fixture purge",
    (
      await api(
        `projects/${id}?permanently_remove=true&full_path=${encodeURIComponent(renamed)}`,
        "DELETE",
      )
    ).status,
  );
}
