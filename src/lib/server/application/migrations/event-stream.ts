import { json } from "@sveltejs/kit";
import {
  createBufferedSseController,
  parseSseLastEventId,
  sseResponse,
} from "$lib/server/core/sse";
import type { EventReplayWindow } from "$lib/server/migrate/database/events";

type Controller = ReadableStreamDefaultController<string>;

export function migrationEventStream(
  locals: App.Locals,
  cursor: string | null,
  subscribe: (controller: Controller) => () => void,
  replayAfter: (id: number) => EventReplayWindow,
  closeIfTerminal?: (controller: Controller) => boolean,
) {
  let afterId: number | undefined;
  try {
    afterId = parseSseLastEventId(cursor);
  } catch {
    return json(
      { error: 'Invalid "after" / Last-Event-ID - must be a non-negative integer' },
      { status: 400 },
    );
  }
  return sseResponse(locals, (controller) => {
    const handoff = createBufferedSseController(controller);
    const unsubscribe = subscribe(handoff.controller);
    let highWater: number | undefined;
    if (afterId !== undefined) {
      const replay = replayAfter(afterId);
      for (const event of replay.events) {
        controller.enqueue(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      if (replay.stale) {
        controller.enqueue(
          `event: cursor-stale\ndata: ${JSON.stringify({ type: "cursor_stale", reason: replay.stale, requestedAfter: afterId, replayFrom: replay.replayFrom, highWater: replay.highWater })}\n\n`,
        );
      }
      highWater = replay.highWater;
    }
    const closed = handoff.activate(highWater);
    if (closeIfTerminal && (closed || closeIfTerminal(controller))) {
      unsubscribe();
      return null;
    }
    return unsubscribe;
  });
}
