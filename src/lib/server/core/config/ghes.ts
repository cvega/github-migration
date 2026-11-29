import { tmpdir } from "node:os";
import { ConfigIssueError } from "../config-issue";
import { catalogDefault, type SettingReader } from "./read";

/** The administrator-configured GHES target profile and its appliance access. */
export function ghesTargetSettings(read: SettingReader) {
  return {
    id: (): string => read.trimmed("GHES_TARGET_ID") || catalogDefault("GHES_TARGET_ID"),
    apiUrl: (): string | undefined => read.raw("GHES_TARGET_API_URL"),
    name: (): string | undefined => read.trimmed("GHES_TARGET_NAME"),
    organizations: (): string[] => read.uniqueTokens("GHES_TARGET_ORG"),
    adminUsername: (): string => read.required("GHES_TARGET_ADMIN_USERNAME"),
    adminToken: (): string => read.required("GHES_TARGET_ADMIN_PAT"),
    /** The administrator token when configured, for availability checks. */
    configuredAdminToken: (): string | undefined => read.trimmed("GHES_TARGET_ADMIN_PAT"),
    sshHost: (): string | undefined => read.trimmed("GHES_TARGET_SSH_HOST"),
    sshPort: (): number => read.port("GHES_TARGET_SSH_PORT"),
    sshUsername: (): string =>
      read.trimmed("GHES_TARGET_SSH_USERNAME") || catalogDefault("GHES_TARGET_SSH_USERNAME"),
    sshPrivateKey(): string {
      const value = read.required("GHES_TARGET_SSH_PRIVATE_KEY");
      if (value.startsWith("-----BEGIN")) return value;
      const decoded = Buffer.from(value, "base64").toString("utf8").trim();
      if (!decoded.startsWith("-----BEGIN")) {
        throw new ConfigIssueError("GHES_TARGET_SSH_PRIVATE_KEY", "pem-private-key");
      }
      return decoded;
    },
    sshHostFingerprint: (): string =>
      read.required("GHES_TARGET_SSH_HOST_KEY_SHA256").replace(/^SHA256:/i, ""),
    remoteDirectory: (): string => read.remoteDirectory("GHES_TARGET_REMOTE_DIR"),
  };
}

function dockerSize(read: SettingReader, name: "EXPORTER_MEMORY" | "EXPORTER_TMPFS_SIZE") {
  const normalized = read.raw(name)?.trim().toLowerCase() || catalogDefault(name);
  if (!/^[1-9]\d*(?:[kmgt]i?b?|b)?$/.test(normalized)) {
    throw new ConfigIssueError(name, "docker-size");
  }
  return normalized;
}

/** The exporter container runtime, images, archive volume and sandbox limits. */
export function exporterSettings(read: SettingReader) {
  const valueOrDefault = (name: "EXPORTER_CPUS" | "EXPORTER_PIDS_LIMIT" | "EXPORTER_NETWORK") =>
    read.trimmed(name) || catalogDefault(name);
  return {
    runtime(): string {
      const runtime = read.trimmed("EXPORTER_RUNTIME") || catalogDefault("EXPORTER_RUNTIME");
      if (!/^[A-Za-z0-9._/-]+$/.test(runtime)) {
        throw new ConfigIssueError("EXPORTER_RUNTIME", "exporter-runtime");
      }
      return runtime;
    },
    archiveVolume: (): string => read.required("EXPORTER_ARCHIVE_VOLUME"),
    gitlabImage: (): string => read.required("GL_EXPORTER_IMAGE"),
    bitbucketImage: (): string => read.required("BBS_EXPORTER_IMAGE"),
    network(): string {
      const network = valueOrDefault("EXPORTER_NETWORK");
      if (
        network === "host" ||
        network.length > 128 ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(network)
      ) {
        throw new ConfigIssueError("EXPORTER_NETWORK", "docker-network");
      }
      return network;
    },
    memory: (): string => dockerSize(read, "EXPORTER_MEMORY"),
    tmpfsSize: (): string => dockerSize(read, "EXPORTER_TMPFS_SIZE"),
    cpus(): number {
      const value = valueOrDefault("EXPORTER_CPUS");
      const parsed = Number(value);
      if (
        !/^\d+(?:\.\d+)?$/.test(value) ||
        !Number.isFinite(parsed) ||
        parsed < 0.1 ||
        parsed > 64
      ) {
        throw new ConfigIssueError("EXPORTER_CPUS", "cpus");
      }
      return parsed;
    },
    pidsLimit(): number {
      const value = valueOrDefault("EXPORTER_PIDS_LIMIT");
      const parsed = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 16 || parsed > 4096) {
        throw new ConfigIssueError("EXPORTER_PIDS_LIMIT", "pids-limit");
      }
      return parsed;
    },
  };
}

/** Local archive storage shared by exporters and archive downloads. */
export function archiveSettings(read: SettingReader) {
  return {
    directory: (): string => read.localDirectory("ARCHIVE_DIR"),
    /** GitHub archive downloads stage under ARCHIVE_DIR as configured, else the OS temp directory. */
    downloadRoot: (): string => read.raw("ARCHIVE_DIR") || tmpdir(),
  };
}
