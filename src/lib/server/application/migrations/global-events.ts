import { getGlobalEventReplayWindow } from "$lib/server/migrate/database/events";
import { subscribeGlobal } from "$lib/server/migrate/manager";
import { migrationEventStream } from "./event-stream";

export function streamGlobalEvents(
  queryParams: URLSearchParams,
  request: Request,
  locals: App.Locals,
) {
  return migrationEventStream(
    locals,
    queryParams.get("after") ?? request.headers.get("Last-Event-ID"),
    subscribeGlobal,
    getGlobalEventReplayWindow,
  );
}
