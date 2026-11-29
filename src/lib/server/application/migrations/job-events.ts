import { json } from "@sveltejs/kit";
import { isTerminalMigrationState } from "$lib/migration-state";
import { getVisibleDetail } from "$lib/server/application/self-service/visible-events";
import { hasActiveAdminSession } from "$lib/server/core/auth/sessions";
import {
  eventDownloadPages,
  getMigrationEventReplayWindow,
} from "$lib/server/migrate/database/events";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { subscribeToMigrationEvents } from "$lib/server/migrate/runs/events";
import { migrationEventStream } from "./event-stream";

export function readMigrationEvents(id: string, url: URL, request: Request, locals: App.Locals) {
  if (locals?.user?.role === "operator") {
    const detail = getVisibleDetail(locals.user.id, id);
    if (!detail) return new Response("Not found", { status: 404 });
    const headers = { "Cache-Control": "no-store" };
    if (url.searchParams.get("download") !== "1")
      return json({ events: detail.events }, { headers });
    return new Response(detail.events.map((e) => `${JSON.stringify(e)}\n`).join(""), {
      headers: {
        ...headers,
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Content-Disposition": 'attachment; filename="recent-migration-events.ndjson"',
      },
    });
  }
  const migration = getMigration(id);
  if (!migration) return new Response("Not found", { status: 404 });
  if (url.searchParams.get("download") === "1") {
    return downloadEvents(migration.id, locals);
  }
  return migrationEventStream(
    locals,
    url.searchParams.get("after") ?? request.headers.get("Last-Event-ID"),
    (controller) => subscribeToMigrationEvents(id, controller),
    (after) => getMigrationEventReplayWindow(id, after),
    (controller) => {
      const state = getMigration(id)?.state ?? migration.state;
      if (!isTerminalMigrationState(state)) return false;
      controller.enqueue(`data: ${JSON.stringify({ type: "done", state })}\n\n`);
      controller.close();
      return true;
    },
  );
}

function downloadEvents(id: string, locals: App.Locals) {
  const tokenHash = locals?.authEnabled ? (locals.sessionTokenHash ?? "") : undefined;
  const pages = eventDownloadPages(id);
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (tokenHash !== undefined && !hasActiveAdminSession(tokenHash)) {
            controller.error(new Error("Event download interrupted"));
            return;
          }
          const page = pages.next();
          if (page.done) controller.close();
          else
            controller.enqueue(
              encoder.encode(page.value.map((event) => `${JSON.stringify(event)}\n`).join("")),
            );
        },
      },
      // Check the session when the consumer requests a page.
      { highWaterMark: 0 },
    ),
    {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Content-Disposition": `attachment; filename="migration-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}-events.ndjson"`,
        "Cache-Control": "no-store",
      },
    },
  );
}
