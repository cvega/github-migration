// Run with bun --no-env-file tests/providers/exporter-source-ca.ts on the Docker host.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "$lib/server/core/config";
import { createClients, createProfileClient } from "$lib/server/core/github";
import { BitbucketServerClient } from "$lib/server/source/bitbucket/client";
import { GitLabClient } from "$lib/server/source/gitlab/client";
import { getExporterSandboxPolicy } from "$lib/server/core/exporter-sandbox";
import { sourceFetch } from "$lib/server/core/source-ca";
import { DockerExporterWorker } from "$lib/server/migrate/exporters/docker";

import { createMigrationSourceRuntime } from "$lib/server/application/adapters/source-runtime";
import { configureMigrationSourceRuntime } from "$lib/server/migrate/ports/source-runtime";

configureMigrationSourceRuntime({
  ...createMigrationSourceRuntime(),
  profiledExportBytes: () => 1024,
});
const directory = mkdtempSync(join(tmpdir(), "source-ca-"));
const archives = join(directory, "archives");
const volume = `source-ca-${crypto.randomUUID()}`;
const hostname = "source-ca.invalid";
const ca = join(directory, "ca.pem");
function run(...args: string[]) {
  const result = Bun.spawnSync(args, { cwd: directory });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString().trim();
}

async function exerciseImages(url: string, trusted: boolean) {
  for (const [provider, image] of [
    ["gitlab", "gh-migrate/gitlab-exporter:1.7.17"],
    ["bitbucket-server", "gh-migrate/bitbucket-exporter:1.13.0"],
  ] as const) {
    const worker = new DockerExporterWorker(
      {
        exporterRuntime: "docker",
        exporterImage: image,
        archiveDirectory: archives,
        exporterArchiveVolume: volume,
        sandbox: getExporterSandboxPolicy(),
      },
      {
        provider,
        jobPrefix: "ca-probe",
        credential: { user: "synthetic-user", token: "synthetic-marker" },
        displayName: "Fixture",
        command: () => ({
          environment:
            provider === "gitlab"
              ? [`GITLAB_API_ENDPOINT=${url}/api/v4`, "GITLAB_API_PRIVATE_TOKEN=fixture"]
              : [],
          arguments: [
            "ruby",
            provider === "gitlab" ? "-rgl_exporter" : "-rbbs_exporter",
            "-e",
            provider === "gitlab"
              ? 'abort "fixture mismatch" unless Gitlab.version.fetch("fixture")'
              : 'abort "fixture mismatch" unless BitbucketServer.new(base_url: ARGV.fetch(0), token: "fixture", ssl_verify: true).version.fetch("fixture")',
            url,
          ],
        }),
      },
    );
    const request = {
      migrationId: crypto.randomUUID(),
      sourceProvider: provider,
      sourceApiUrl: url,
      sourceHostOverride: `${hostname}:host-gateway`,
      sourceOrg: "fixture",
      sourceRepo: "fixture",
      lockSource: false,
    };
    const { jobId } = await worker.submit(request);
    try {
      const mounts = JSON.parse(
        run("docker", "inspect", "--format", "{{json .Mounts}}", jobId),
      ) as {
        Destination: string;
        Source: string;
        RW: boolean;
      }[];
      const mount = mounts.find(({ Destination }) => Destination === "/source-ca.pem");
      if (trusted) {
        assert.equal(mount?.Source, ca);
        assert.equal(mount?.RW, false);
      } else assert.equal(mount, undefined);
      const wait = Bun.spawn(["docker", "wait", jobId], { stdout: "pipe" });
      const code = (await new Response(wait.stdout).text()).trim();
      assert.equal(await wait.exited, 0);
      const logs = Bun.spawnSync(["docker", "logs", jobId]);
      const diagnostic = logs.stderr.toString() + logs.stdout.toString();
      if (trusted) assert.equal(code, "0", diagnostic);
      else {
        assert.notEqual(code, "0");
        assert.match(diagnostic, /certificate verify failed/i);
      }
      console.log(`${image}: ${trusted ? "verified HTTPS" : "certificate rejected"}`);
    } finally {
      await worker.cleanup(jobId, request.migrationId);
    }
  }
}

try {
  delete process.env.SOURCE_CA_BUNDLE;
  const gateway = run(
    "docker",
    "network",
    "inspect",
    "--format",
    "{{(index .IPAM.Config 0).Gateway}}",
    "bridge",
  );
  run(
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Fixture CA",
    "-keyout",
    "ca.key",
    "-out",
    ca,
  );
  run(
    "openssl",
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    `/CN=${hostname}`,
    "-keyout",
    "source.key",
    "-out",
    "source.csr",
  );
  writeFileSync(join(directory, "extensions"), `subjectAltName=DNS:${hostname},IP:${gateway}\n`);
  run(
    "openssl",
    "x509",
    "-req",
    "-in",
    "source.csr",
    "-CA",
    ca,
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    "extensions",
    "-out",
    "source.crt",
  );
  const server = Bun.serve({
    hostname: "0.0.0.0",
    port: 0,
    tls: {
      cert: readFileSync(join(directory, "source.crt")),
      key: readFileSync(join(directory, "source.key")),
    },
    fetch: (request) =>
      new URL(request.url).pathname === "/"
        ? new Response("fixture")
        : Response.json({ fixture: true }),
  });
  try {
    mkdirSync(archives);
    run("docker", "volume", "create", "--opt", "type=none", "--opt", "o=bind", "--opt", `device=${archives}`, volume);
    const local = `https://${gateway}:${server.port}`;
    const remote = `https://${hostname}:${server.port}`;
    await assert.rejects(sourceFetch(local)(local), /certificate/i);
    await exerciseImages(remote, false);
    process.env.SOURCE_CA_BUNDLE = join(directory, "extensions");
    assert.throws(
      config.sources.caBundle,
      /^ConfigIssueError: SOURCE_CA_BUNDLE must name a readable PEM/,
    );
    process.env.SOURCE_CA_BUNDLE = ca;
    assert.equal(await (await sourceFetch(local)(local)).text(), "fixture");
    await assert.rejects(sourceFetch("https://other.invalid")(local), /certificate/i);
    const github = createClients({
      sourceApiUrl: local,
      sourceAuth: { token: "fixture" },
      targetApiUrl: local,
      targetAuth: { token: "fixture" },
    });
    const profile = createProfileClient({ token: "fixture" }, local, AbortSignal.timeout(5000));
    const gitlab = new GitLabClient({ baseUrl: local, token: "fixture" });
    const bitbucket = new BitbucketServerClient({
      baseUrl: local,
      username: "fixture",
      password: "fixture",
    });
    for (const result of [
      (await github.source.request("GET /meta")).data,
      (await profile.request("GET /meta")).data,
      (await gitlab.get("/version")).data,
      await bitbucket.get("/application-properties"),
    ])
      assert.deepEqual(result, { fixture: true });
    await assert.rejects(
      github.target.request("GET /meta", { request: { retries: 0 } }),
      /certificate/i,
    );
    await exerciseImages(remote, true);
  } finally {
    await server.stop(true);
    run("docker", "volume", "rm", volume);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
