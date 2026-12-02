import { matchSourceEdition, type SourceEdition } from "$lib/source/editions";
import type { SettingReader } from "./read";

export type Hosting = SourceEdition["hosting"];

export function githubConfigured(read: SettingReader, hosting: Hosting): boolean {
  const prefix = hosting === "cloud" ? "GITHUB_CLOUD_SOURCE" : "GITHUB_SOURCE";
  return Boolean(
    read.trimmed(`${prefix}_TOKEN`) ||
      (read.trimmed(`${prefix}_APP_ID`) &&
        read.trimmed(`${prefix}_APP_INSTALLATION_ID`) &&
        read.trimmed(`${prefix}_APP_PRIVATE_KEY`)),
  );
}

export function gitlabHosting(read: SettingReader): Hosting {
  return read.trimmed("GITLAB_CLOUD_SOURCE_TOKEN") ? "cloud" : "self-hosted";
}

export function assertSourceHosting(read: SettingReader): void {
  const githubUrl = read.trimmed("GITHUB_SOURCE_URL");
  if (
    (!githubUrl && githubConfigured(read, "self-hosted")) ||
    (githubUrl && matchSourceEdition("github", githubUrl)?.hosting !== "self-hosted")
  ) {
    throw new Error(
      "GITHUB_SOURCE_URL must identify GHES. GitHub.com now uses GITHUB_CLOUD_SOURCE_*",
    );
  }
  const cloudUrl = read.trimmed("GITHUB_CLOUD_SOURCE_URL");
  if (
    cloudUrl &&
    !/^https:\/\/api\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com\/?$/i.test(cloudUrl)
  )
    throw new Error(
      "GITHUB_CLOUD_SOURCE_URL must be blank for GitHub.com or https://api.<subdomain>.ghe.com for GHE.com. GHES uses GITHUB_SOURCE_URL",
    );
  for (const [provider, name, cloud] of [
    ["gitlab", "GITLAB_SOURCE_URL", "GITLAB_CLOUD_SOURCE_*"],
    ["bitbucket-server", "BITBUCKET_SOURCE_URL", "BITBUCKET_CLOUD_SOURCE_*"],
  ] as const) {
    const url = read.trimmed(name);
    if (url && matchSourceEdition(provider, url)?.hosting !== "self-hosted")
      throw new Error(`${name} must identify a self-hosted instance. For cloud use ${cloud}`);
  }
}
