// Save observations in private lab storage. Canonicalize org-specific paths for pairwise comparison.
import { readFileSync, writeFileSync } from "node:fs";

import { approvedTarget } from "./target";

const e = process.env,
  base = approvedTarget(),
  lab = e.LAB!;
const [mode = "", label = ""] = process.argv.slice(2);
if (!["single", "bundled"].includes(mode) || !/^[a-z0-9-]+$/.test(label))
  throw Error("Invalid run");
const org = `bundle-spike-${mode}`;
async function get(path: string) {
  const r = await fetch(`${base}/api/v3/${path}`, {
    redirect: "error",
    headers: { Authorization: `Bearer ${e.GHES_TARGET_TOKEN}` },
  });
  if (!r.ok) throw Error(`API ${r.status}`);
  return r.json();
}
const info = await get(`orgs/${org}`);
if (String(info.id) !== readFileSync(`${lab}/${org}.id`, "utf8"))
  throw Error("Organization mismatch");
const repos = await get(`orgs/${org}/repos?per_page=100`);
const result: Record<string, unknown> = {};
for (const repo of repos) {
  const path = `repos/${org}/${repo.name}`;
  const issues = await get(`${path}/issues?state=all&per_page=100`);
  const comments = await get(`${path}/issues/comments?per_page=100`);
  const teams = await get(`${path}/teams`);
  const collaborators = (await get(`${path}/collaborators?per_page=100`))
    .map((c: { id: number; role_name: string }) => [c.id, c.role_name])
    .sort();
  const memberships = [];
  for (const team of teams)
    memberships.push([
      team.slug,
      team.permission,
      team.permissions,
      (await get(`orgs/${org}/teams/${team.slug}/members`)).map((m: { id: number }) => m.id).sort(),
    ]);
  const refs = [];
  for (const suffix of [".git", ".wiki.git"]) {
    const auth = Buffer.from(`${e.GHES_TARGET_USERNAME}:${e.GHES_TARGET_TOKEN}`).toString("base64");
    const p = Bun.spawn(["git", "ls-remote", "--refs", `${base}/${org}/${repo.name}${suffix}`], {
      env: {
        PATH: e.PATH,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}`,
        GIT_TERMINAL_PROMPT: "0",
      },
      stdout: "pipe",
      stderr: "ignore",
    });
    const output = await new Response(p.stdout).text();
    refs.push((await p.exited) === 0 ? output.trim().split("\n").filter(Boolean).sort() : null);
  }
  result[repo.name] = {
    visibility: repo.visibility,
    collaborators,
    refs,
    memberships: memberships.sort(),
    issues: issues
      .map((i: { number: number; user: { id: number } }) => [i.number, i.user.id])
      .sort(),
    comments: comments
      .map((c: { body: string; user: { id: number } }) => [
        new Bun.CryptoHasher("sha256").update(c.body).digest("hex"),
        c.user.id,
      ])
      .sort(),
  };
}
writeFileSync(`${lab}/${mode}-${label}.json`, JSON.stringify(result), { mode: 0o600 });
console.log("repositories observed", repos.length);
