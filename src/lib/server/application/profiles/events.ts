import { sseResponse } from "$lib/server/core/sse";
import { getProfileRun } from "$lib/server/profile/database/runs";
import { sendProfileEvent, subscribeProfile } from "$lib/server/profile/events";

const defaults = { getProfileRun, sendProfileEvent, subscribeProfile, terminalPollMs: 2_000 };
let dependencies = { ...defaults };
export function __setProfileEventDependenciesForTests(
  overrides: Partial<typeof defaults>,
): () => void {
  dependencies = { ...defaults, ...overrides };
  return () => {
    dependencies = { ...defaults };
  };
}
export function streamProfileEvents(id: string, locals: App.Locals) {
  const run = dependencies.getProfileRun(id);
  if (!run) return new Response("Not found", { status: 404 });
  return sseResponse(locals, (controller) => {
    const unsubscribe = dependencies.subscribeProfile(id, controller);
    let poll: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      if (poll) clearInterval(poll);
      poll = undefined;
      unsubscribe();
    };
    const state = dependencies.getProfileRun(id)?.state ?? run.state;
    if (state !== "running") {
      dependencies.sendProfileEvent(controller, { type: "done", state });
      controller.close();
      cleanup();
      return null;
    }
    poll = setInterval(() => {
      const current = dependencies.getProfileRun(id)?.state;
      if (current && current !== "running") {
        dependencies.sendProfileEvent(controller, { type: "done", state: current });
        cleanup();
        controller.close();
      }
    }, dependencies.terminalPollMs);
    poll.unref?.();
    return cleanup;
  });
}
