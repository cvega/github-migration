import { expect, test } from "bun:test";
import { sourceEditionLabel } from "./editions";

test.each([
  ["github", "https://api.github.com", "GitHub.com", "api.github.com", "cloud"],
  ["github", "https://api.acme.ghe.com", "GHE.com", "api.acme.ghe.com", "cloud"],
  [
    "github",
    "https://ghes.example/api/v3",
    "GitHub Enterprise Server",
    "ghes.example",
    "self-hosted",
  ],
  ["gitlab", "https://gitlab.com/api/v4", "GitLab.com", "gitlab.com", "cloud"],
  [
    "gitlab",
    "https://gitlab.example:8443/api/v4",
    "GitLab Self-Managed",
    "gitlab.example:8443",
    "self-hosted",
  ],
  [
    "bitbucket-server",
    "https://api.bitbucket.org/2.0",
    "Bitbucket Cloud",
    "api.bitbucket.org",
    "cloud",
  ],
  [
    "bitbucket-server",
    "https://bitbucket.test/rest/api/1.0",
    "Bitbucket Data Center",
    "bitbucket.test",
    "self-hosted",
  ],
] as const)("labels %s at %s", (provider, url, label, host, hosting) => {
  expect(sourceEditionLabel(provider, url)).toMatchObject({ label, host, hosting });
});
