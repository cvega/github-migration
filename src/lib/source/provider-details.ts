import type { SourceProjectProviderDetails } from "./types";

type BitbucketServerProjectDetails = Extract<
  SourceProjectProviderDetails,
  { provider: "bitbucket-server" }
>;

/** The Bitbucket fork and LFS details of a project, or null for any other provider's details. */
export function bitbucketProjectDetails(
  details: SourceProjectProviderDetails | undefined,
): BitbucketServerProjectDetails | null {
  return details?.provider === "bitbucket-server" ? details : null;
}
