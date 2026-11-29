import { getGlobalEventReplayWindow } from "$lib/server/migrate/database/events";
import { subscribeToGlobalMigrationEvents } from "$lib/server/migrate/runs/events";
import { migrationEventStream } from "./event-stream";

export function streamGlobalEvents(
  queryParams: URLSearchParams,
  request: Request,
  locals: App.Locals,
) {
  return migrationEventStream(
    locals,
    queryParams.get("after") ?? request.headers.get("Last-Event-ID"),
    subscribeToGlobalMigrationEvents,
    getGlobalEventReplayWindow,
  );
}
