// Push synthetic incompressible data only to the new fixture whose numeric ID we recorded.

import { randomFillSync } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";

const e = process.env;
if (e.GITLAB_SOURCE_URL !== "https://gitlab.test") throw Error("Source mismatch");
const { id, full } = JSON.parse(readFileSync(`${e.LAB}/internal-project.json`, "utf8"));
const url = `${e.GITLAB_SOURCE_URL}/${full}.git`,
  cwd = `${e.LAB}/large/local`;
const env = {
  PATH: e.PATH,
  HOME: cwd,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSL_CAINFO: e.SOURCE_CA_BUNDLE,
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "http.extraHeader",
  GIT_CONFIG_VALUE_0:
    "Authorization: Basic " +
    Buffer.from(`${e.GITLAB_SOURCE_USERNAME}:${e.GITLAB_SOURCE_TOKEN}`).toString("base64"),
  GIT_CONFIG_KEY_1: "http.followRedirects",
  GIT_CONFIG_VALUE_1: "false",
};
async function git(args: string[]) {
  if (await Bun.spawn(["git", ...args], { cwd, env, stderr: "ignore", stdout: "ignore" }).exited)
    throw Error("Fixture git operation failed");
}
mkdirSync(cwd, { mode: 0o700 });
await git(["init", "-q"]);
const buf = Buffer.alloc(1024 * 1024);
for (let i = 0; i < 17; i++) {
  const fd = openSync(`${cwd}/sample-${i}`, "wx", 0o600);
  for (let j = 0; j < 64; j++) writeSync(fd, randomFillSync(buf));
  closeSync(fd);
}
await git(["add", "."]);
await git([
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
  "commit",
  "-qm",
  "Synthetic staging sample",
]);
const check = await fetch(`${e.GITLAB_SOURCE_URL}/api/v4/projects/${id}`, {
  redirect: "error",
  tls: { ca: await Bun.file(e.SOURCE_CA_BUNDLE!).text() },
  headers: { "PRIVATE-TOKEN": e.GITLAB_SOURCE_TOKEN! },
});
if (
  !check.ok ||
  (await check.json()).http_url_to_repo !== url ||
  !/^bundle-spike-[0-9a-f-]{36}$/.test(full.split("/").pop())
)
  throw Error("Fixture mismatch");
await git(["-c", "pack.threads=1", "push", url, "HEAD:refs/heads/staging-sample"]);
console.log("Pushed 1088 MiB to fixture branch");
