import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getCACertificates } from "node:tls";
import { ConfigIssueError } from "../config-issue";

export function sourceCaSetting(readPath: () => string | undefined) {
  let cached: { path: string; ca: string[] } | undefined;

  return function sourceCaBundle() {
    const configured = readPath();
    if (!configured) return undefined;
    const path = resolve(configured);
    if (cached?.path === path) return cached;
    try {
      const pem = readFileSync(path, "utf8");
      const blocks = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
      const certs = pem.match(blocks);
      if (!certs?.length || pem.replace(blocks, "").includes("-----BEGIN")) throw new Error();
      for (const cert of certs) new X509Certificate(cert);
      cached = { path, ca: [...getCACertificates("default"), ...certs] };
      return cached;
    } catch {
      throw new ConfigIssueError("SOURCE_CA_BUNDLE", "pem-bundle");
    }
  };
}
