import { json } from "@sveltejs/kit";
import {
  describeDiscoveryFailure,
  discoverNamespacePage,
} from "$lib/server/application/adapters/namespace-discovery";
import { selectedProfileConnection } from "$lib/server/application/adapters/profile-connection";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { configIssueOf } from "$lib/server/core/config-issue";
import { isSourceProvider } from "$lib/source-provider";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ url, request, locals }) => {
  requireAdminIfAuthEnabled(locals);
  const provider = url.searchParams.get("provider");
  const raw = url.searchParams.get("cursor") ?? "0";
  if (!isSourceProvider(provider) || !/^\d{1,9}$/.test(raw))
    return json({ error: "Invalid source or cursor" }, { status: 400 });
  try {
    const urlParam = url.searchParams.get("sourceApiUrl");
    const connection = selectedProfileConnection(provider, urlParam ?? undefined);
    return json(
      await discoverNamespacePage(provider, Number(raw), request.signal, connection?.hosting),
      {
        headers: { "Cache-Control": "no-store" },
      },
    );
  } catch (error) {
    const issue = configIssueOf(error);
    if (issue) return json({ error: issue.text }, { status: 400 });
    const failure = describeDiscoveryFailure(provider, error);
    console.warn(`[profile] ${provider} discovery failed (${failure.log})`);
    return json(
      {
        error:
          failure.reason === "unknown"
            ? "Could not list namespaces from this source. Check the connection and its read permissions."
            : failure.detail,
        reason: failure.reason,
      },
      { status: 502 },
    );
  }
};
