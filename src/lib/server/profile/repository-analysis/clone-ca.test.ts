import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConfig } from "$lib/server/core/config";
import { analyzeRepository, runAnalyzerCommand } from "./analyze-repository";

test("a private HTTPS Git mirror requires the configured source CA", async () => {
  const directory = await mkdtemp(join(tmpdir(), "analyzer-source-ca-"));
  let server: ReturnType<typeof Bun.serve> | undefined;
  const setup = (...command: string[]) => {
    const result = Bun.spawnSync(command, { cwd: directory });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  try {
    setup(
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-subj",
      "/CN=Analysis test CA",
      "-days",
      "1",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
    );
    setup(
      "openssl",
      "req",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-keyout",
      "server.key",
      "-out",
      "server.csr",
    );
    await Bun.write(join(directory, "ext"), "subjectAltName=IP:127.0.0.1\n");
    setup(
      "openssl",
      "x509",
      "-req",
      "-in",
      "server.csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-days",
      "1",
      "-extfile",
      "ext",
      "-out",
      "server.pem",
    );
    // OpenSSL and Git can observe adjacent seconds at the certificate validity boundary.
    await Bun.sleep(1_100);
    setup("git", "init", "--bare", "widgets.git");
    setup("git", "--git-dir=widgets.git", "update-server-info");
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: {
        key: Bun.file(join(directory, "server.key")),
        cert: Bun.file(join(directory, "server.pem")),
      },
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/acme/widgets.git/info/refs" || path === "/acme/widgets.git/HEAD")
          return new Response(Bun.file(join(directory, path.slice("/acme/".length))));
        return new Response(null, { status: 404 });
      },
    });
    const job = {
      id: "job",
      analysisRunId: "analysis",
      profileRunId: "profile",
      profileRepoId: 1,
      nameWithOwner: "acme/widgets",
      sourceApiUrl: server.url.origin,
      attempt: 1,
      estimatedWorkspaceBytes: null,
    };
    const analyze = (path?: string) =>
      analyzeRepository(
        job,
        {
          workspaceRoot: directory,
          sourceCa: createConfig(() => ({ SOURCE_CA_BUNDLE: path })).sources.caBundle()?.ca,
        },
        {
          getSourceToken: async () => "fixture",
          run: (command, options) =>
            command[0] === "git-sizer" || command.includes("lfs")
              ? Promise.resolve({ exitCode: 0, stdout: "fixture version", stderr: "" })
              : runAnalyzerCommand(command, options),
        },
      );
    await expect(analyze()).rejects.toThrow("Git mirror clone failed certificate verification");
    expect((await analyze(join(directory, "ca.pem"))).mirrorSizeBytes).toBeGreaterThan(0);
    expect(await Bun.file(join(directory, "analysis/1/1/clone-ca.pem")).exists()).toBe(false);
  } finally {
    await server?.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});
