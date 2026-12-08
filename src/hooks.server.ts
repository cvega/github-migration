import type { HandleServerError } from "@sveltejs/kit/hooks";
import { building, dev } from "$app/env";
import { createMigrationSourceRuntime } from "$lib/server/application/adapters/source-runtime";
import { startDashboardInstance } from "$lib/server/application/dashboard-instance";
import { authorizedGroupedMember } from "$lib/server/application/migrations/grouped-review";
import { configureOperatorJobPolicy } from "$lib/server/application/self-service/jobs";
import { resolveSession, SESSION_COOKIE } from "$lib/server/core/auth/sessions";
import { config } from "$lib/server/core/config";
import { createRequestHandler } from "$lib/server/core/request-handler";
import { publicFailureMessage, safeErrorReason } from "$lib/server/core/safe-error";
import { configureMigrationSourceRuntime } from "$lib/server/migrate/ports/source-runtime";
import { setGroupedMemberPolicy } from "$lib/server/migrate/runs/queue";

if (!building) {
  config.sources.assertHosting();
  config.sources.caBundle();
}
configureMigrationSourceRuntime(createMigrationSourceRuntime());
configureOperatorJobPolicy();
setGroupedMemberPolicy(authorizedGroupedMember);
// `import.meta.hot` exists only under a development server, never in production.
const { authEnabled } = await startDashboardInstance({
  dataDirectory: config.instance.dataDirectory(),
  building,
  dev,
  hot: import.meta.hot,
});

export const handle = createRequestHandler({
  authEnabled,
  resolveSession,
  sessionCookie: SESSION_COOKIE,
});

export const handleError: HandleServerError = async ({ error, event, kind }) => {
  if (kind !== "unknown") return;
  const id = Bun.randomUUIDv7().slice(0, 8);
  console.error(
    `[error ${id}] ${event.request.method} ${event.url.pathname}`,
    safeErrorReason(error),
  );
  return { message: `${publicFailureMessage(error, "Internal error")} (ref: ${id})`, code: id };
};
