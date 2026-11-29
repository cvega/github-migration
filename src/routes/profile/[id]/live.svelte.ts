import { createReconnectingEventSource } from "$lib/sse";
import type { PageData } from "./$types";

type ProfileStatus = Pick<PageData, "run" | "inventorySummary">;

interface LiveProfileOptions {
  getData(): PageData;
  getDetailQuery(): string;
  getRepositoryQuery(): string;
  getRepositoryPage(): number;
  getRepositorySearch(): string;
  getReadinessFilter(): string;
  setRepositoryPage(page: number): void;
}

interface ProfileStreamMessage {
  type?: string;
  phase?: string;
  discovered?: number;
  page?: number;
}

// Progress frames arrive in bursts; one status refresh per window is enough.
const PROGRESS_REFRESH_DELAY_MS = 500;
const FALLBACK_POLL_INTERVAL_MS = 5_000;
// A typed search waits briefly so each keystroke does not fetch a page.
const SEARCH_DEBOUNCE_MS = 200;

function parseProfileMessage(data: string): ProfileStreamMessage | null {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

/**
 * Wrap a refresh so concurrent callers share the request in flight, and a
 * call made during it runs exactly one more refresh afterwards.
 */
function coalesceRefresh(
  refresh: () => Promise<string | undefined>,
): () => Promise<string | undefined> {
  let inFlight: Promise<string | undefined> | undefined;
  let trailing = false;
  return async () => {
    if (inFlight) {
      trailing = true;
      return inFlight;
    }
    let state: string | undefined;
    do {
      trailing = false;
      inFlight = refresh();
      state = await inFlight;
      inFlight = undefined;
    } while (trailing);
    return state;
  };
}

export class LiveProfileController {
  private polled = $state<PageData | null>(null);
  private polledStatus = $state<ProfileStatus | null>(null);
  private refreshSequence = 0;
  private repositorySequence = 0;

  livePhase = $state<string | null>(null);
  inventoryProgress = $state<{ discovered: number; page: number } | null>(null);

  constructor(private readonly options: LiveProfileOptions) {
    $effect(() => this.refreshRepositoryPageWhenIdle());
    $effect(() => this.followRunningProfile());
  }

  /** Reload the repository page for the current filters, unless the run is still streaming. */
  private refreshRepositoryPageWhenIdle(): (() => void) | undefined {
    this.options.getData().run.id;
    this.options.getRepositoryPage();
    const search = this.options.getRepositorySearch();
    this.options.getReadinessFilter();
    const data = this.options.getData();
    const runState = this.freshStatus?.run.state ?? data.run.state;
    if (runState === "running") return undefined;
    const timer = setTimeout(
      () => void this.refreshRepositoryPage(),
      search ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => clearTimeout(timer);
  }

  /**
   * Stream a running profile's progress and refresh its status as it changes.
   * When the stream gives up, poll status until the run leaves "running".
   */
  private followRunningProfile(): (() => void) | undefined {
    const data = this.options.getData();
    const id = data.run.id;
    if (data.run.state !== "running") return undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackPoll: ReturnType<typeof setInterval> | undefined;
    const refreshCoalesced = coalesceRefresh(() => this.refresh());
    const scheduleRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void refreshCoalesced();
      }, PROGRESS_REFRESH_DELAY_MS);
    };
    const stopFallbackPoll = () => {
      if (fallbackPoll) clearInterval(fallbackPoll);
      fallbackPoll = undefined;
    };
    const connection = createReconnectingEventSource({
      url: () => `/api/profile/${id}/events`,
      onRetriesExhausted: () => {
        if (fallbackPoll) return;
        const poll = async () => {
          const state = await refreshCoalesced();
          if (state && state !== "running") {
            stopFallbackPoll();
            connection.destroy();
          }
        };
        void poll();
        fallbackPoll = setInterval(poll, FALLBACK_POLL_INTERVAL_MS);
      },
      onMessage: (event, controls) => {
        const message = parseProfileMessage(event.data);
        if (!message) return;
        this.applyProgress(message);
        if (message.type === "done") {
          void refreshCoalesced().finally(() => controls.destroy());
        } else if (message.type === "progress" || message.type === "inventory-progress") {
          scheduleRefresh();
        }
      },
      onDestroy: () => {
        if (refreshTimer) clearTimeout(refreshTimer);
        stopFallbackPoll();
      },
    });
    return () => connection.destroy();
  }

  private applyProgress(message: ProfileStreamMessage): void {
    if (message.type === "progress" && message.phase) this.livePhase = message.phase;
    if (
      message.type === "inventory-progress" &&
      message.discovered !== undefined &&
      message.page !== undefined
    ) {
      this.inventoryProgress = { discovered: message.discovered, page: message.page };
    }
    if (message.type === "done") {
      this.livePhase = null;
      this.inventoryProgress = null;
    }
  }

  private get fresh(): PageData | null {
    const data = this.options.getData();
    return this.polled?.run.id === data.run.id ? this.polled : null;
  }

  private get freshStatus(): ProfileStatus | null {
    const data = this.options.getData();
    return this.polledStatus?.run.id === data.run.id ? this.polledStatus : null;
  }

  get run() {
    return this.freshStatus?.run ?? this.fresh?.run ?? this.options.getData().run;
  }

  get repos() {
    return this.fresh?.repos ?? this.options.getData().repos;
  }

  get repoPage() {
    return this.fresh?.repoPage ?? this.options.getData().repoPage;
  }

  get planningRepos() {
    return this.fresh?.planningRepos ?? this.options.getData().planningRepos;
  }

  get targetNameExceptions() {
    return (this.fresh ?? this.options.getData()).targetNameExceptions;
  }

  get inventorySummary() {
    return (
      this.freshStatus?.inventorySummary ??
      this.fresh?.inventorySummary ??
      this.options.getData().inventorySummary
    );
  }

  get scale() {
    return this.fresh?.scale ?? this.options.getData().scale;
  }

  get composition() {
    return this.fresh?.composition ?? this.options.getData().composition;
  }

  get summary() {
    return this.fresh?.summary ?? this.options.getData().summary;
  }

  get estimate() {
    return this.fresh?.estimate ?? this.options.getData().estimate;
  }

  private async refreshRepositoryPage(): Promise<void> {
    const sequence = ++this.repositorySequence;
    try {
      const data = this.options.getData();
      const response = await fetch(
        `/api/profile/${data.run.id}?${this.options.getRepositoryQuery()}`,
      );
      if (!response.ok || sequence !== this.repositorySequence) return;
      const next = await response.json();
      if (sequence !== this.repositorySequence) return;
      this.polled = { ...(this.fresh ?? data), ...next };
      this.options.setRepositoryPage(next.repoPage.page);
    } catch {
      // Preserve the last successfully loaded repository page.
    }
  }

  private async refresh(): Promise<string | undefined> {
    const sequence = ++this.refreshSequence;
    try {
      const data = this.options.getData();
      const response = await fetch(`/api/profile/${data.run.id}?view=status`);
      if (!response.ok) return undefined;
      const next = await response.json();
      if (sequence === this.refreshSequence) this.polledStatus = next;
      if (next.run?.state !== "running") {
        const detailResponse = await fetch(
          `/api/profile/${data.run.id}?${this.options.getDetailQuery()}`,
        );
        if (detailResponse.ok) {
          const detail = await detailResponse.json();
          if (sequence === this.refreshSequence) this.polled = detail;
        }
      }
      return next.run?.state;
    } catch {
      return undefined;
    }
  }
}
