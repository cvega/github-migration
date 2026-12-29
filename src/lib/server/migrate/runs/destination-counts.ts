import { sleep } from "$lib/server/core/polling";
import {
  deferDestinationCounts,
  nextDestinationCounts,
  pauseDestinationCounts,
  saveDestinationCounts,
} from "../database/destination-counts";
import { getMigration } from "../database/migrations";
import { fetchMigrationTargetCounts } from "../target-counts";

const REQUEST_SPACING_MS = 1000;
const MAX_ATTEMPTS = 3;
const RATE_LIMIT_FALLBACK_MS = 60_000;

async function rateLimitDelay(response: Response, now: number) {
  const retryAfter = response.headers.get("retry-after");
  const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
  const limited = response.status === 403 && (retryAfter || (await secondaryLimit(response)));
  if (response.status !== 429 && !exhausted && !limited) return 0;

  const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
  const retryAt =
    retryAfter && /^\d+$/.test(retryAfter)
      ? now + Number(retryAfter) * 1000
      : Date.parse(retryAfter ?? "");
  const delay = Math.max(
    Number.isFinite(reset) ? reset - now : 0,
    Number.isFinite(retryAt) ? retryAt - now : 0,
  );
  return delay > 0 ? delay : RATE_LIMIT_FALLBACK_MS;
}

async function secondaryLimit(response: Response) {
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  return (
    !!body &&
    typeof body === "object" &&
    "message" in body &&
    typeof body.message === "string" &&
    /secondary rate limit|abuse detection/i.test(body.message)
  );
}

type Transport = NonNullable<Parameters<typeof fetchMigrationTargetCounts>[1]>["fetch"];

function paceRequests(spacing: number) {
  let pending = Promise.resolve();
  let nextRequest = 0;
  return (send: () => Promise<Response>, signal: AbortSignal) => {
    const request = pending.then(async () => {
      await sleep(Math.max(0, nextRequest - Date.now()), signal);
      signal.throwIfAborted();
      nextRequest = Date.now() + spacing;
      return send();
    });
    pending = request.then(
      () => {},
      () => {},
    );
    return request;
  };
}

export function createDestinationCountWorker(
  options: { fetch?: Transport; spacingMs?: number } = {},
) {
  const stop = new AbortController();
  const transport = options.fetch ?? fetch;
  const send = paceRequests(options.spacingMs ?? REQUEST_SPACING_MS);
  let active: Promise<void> | undefined;

  async function collect(id: string, attempts: number) {
    const migration = getMigration(id);
    if (migration?.state !== "succeeded") return;
    const job = new AbortController();
    const signal = AbortSignal.any([stop.signal, job.signal, AbortSignal.timeout(90_000)]);
    let cooldown = 0;
    const request: Transport = (url, init) =>
      send(async () => {
        if (cooldown > Date.now()) throw new Error("Destination rate limit reached");
        const response = await transport(url, {
          ...init,
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          redirect: "error",
        });
        const now = Date.now();
        const delay = await rateLimitDelay(response, now);
        if (delay && !stop.signal.aborted) {
          cooldown = now + delay;
          pauseDestinationCounts(migration.targetApiUrl, cooldown);
        }
        return response;
      }, signal);
    try {
      const counts = await fetchMigrationTargetCounts(migration, { fetch: request, retry: false });
      if (!stop.signal.aborted) saveDestinationCounts(migration, counts, new Date().toISOString());
    } catch {
      if (!stop.signal.aborted) {
        const nextAttempt = cooldown ? attempts : attempts + 1;
        const due =
          nextAttempt < MAX_ATTEMPTS
            ? Math.max(cooldown, Date.now() + 30_000 * 2 ** nextAttempt)
            : null;
        deferDestinationCounts(migration, nextAttempt, due);
      }
    } finally {
      job.abort();
    }
  }

  function tick() {
    if (stop.signal.aborted || active) return active;
    const next = nextDestinationCounts(Date.now());
    if (!next) return;
    active = collect(next.id, next.attempts).finally(() => {
      active = undefined;
    });
    return active;
  }

  return { tick, stop: () => stop.abort() };
}

export function startDestinationCounts() {
  const worker = createDestinationCountWorker();
  const interval = setInterval(() => {
    Promise.resolve()
      .then(worker.tick)
      .catch(() => {
        console.warn("[destination counts] Background collection did not settle");
      });
  }, 1000).unref();
  return () => {
    clearInterval(interval);
    worker.stop();
  };
}
