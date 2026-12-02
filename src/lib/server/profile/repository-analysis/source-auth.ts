import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import { getGitHubSourceConfig } from "$lib/server/core/auth";
import { config, decodeBase64Pem } from "$lib/server/core/config";
import { validateProfileCredentialScope } from "$lib/server/core/credential-scope";
import { sourceFetch } from "$lib/server/core/source-ca";
import { matchSourceEdition } from "$lib/source/editions";
import { getSourceProjectIdentity } from "$lib/source-provider";
import { RepositoryAnalysisError } from "./analyze-repository";

export async function getRepositoryAnalysisSourceToken(
  sourceApiUrl: string,
  nameWithOwner: string,
): Promise<string> {
  const hosting = matchSourceEdition("github", sourceApiUrl)?.hosting;
  const configured = getGitHubSourceConfig(hosting);
  if (!configured.apiUrl || sourceApiUrl !== configured.apiUrl) {
    throw new RepositoryAnalysisError("Profile no longer matches the configured GitHub source");
  }
  const { namespace } = getSourceProjectIdentity("github", nameWithOwner);
  if (validateProfileCredentialScope("github", namespace, hosting)) {
    throw new RepositoryAnalysisError("Repository is outside the current GitHub profile scope");
  }
  const app = config.auth.source.app(hosting);
  const appId = app.appId?.trim();
  const privateKey = app.privateKey?.trim();
  const installationId = app.installationId?.trim();
  if (appId && privateKey && installationId) {
    const client = new Octokit({
      authStrategy: createAppAuth,
      auth: {
        appId,
        privateKey: decodeBase64Pem(privateKey),
        installationId,
      },
      baseUrl: sourceApiUrl,
      request: { fetch: sourceFetch(sourceApiUrl) },
    });
    const result = await client.auth({ type: "installation" });
    if (
      result &&
      typeof result === "object" &&
      "token" in result &&
      typeof result.token === "string" &&
      result.token.trim()
    )
      return result.token;
    throw new RepositoryAnalysisError("GitHub did not return an installation token");
  }

  const pat = config.auth.source.pat(hosting)?.trim();
  if (pat) return pat;
  throw new RepositoryAnalysisError("Repository analysis requires recoverable source credentials");
}
