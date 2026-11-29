import { readApiErrorReason } from "$lib/api-error";
import { ConfirmAction } from "$lib/confirm-action.svelte";
import { createGlobalEventSource } from "$lib/migrate/live.svelte";
import {
  type CredentialSettings,
  createMigrationForm,
  envAuthFlags,
} from "$lib/migrate/migration-form.svelte";
import type { Counts, Migration, Snapshot } from "$lib/migrate/types";
import { getTargetPlatformPresentation } from "$lib/migration-target";
import { getSourceProviderAdapter, type SourceProvider } from "$lib/source-provider";
import type { PageData } from "./$types";

// Live work first, then what needs attention, then finished work.
const STATE_SORT_ORDER: Record<Migration["state"], number> = {
  running: 0,
  cancelling: 1,
  pending: 2,
  queued: 3,
  reconciliation_required: 4,
  failed: 5,
  succeeded: 6,
  cancelled: 7,
};

// Coalesces a burst of streamed events into one page reload.
const REFRESH_DEBOUNCE_MS = 300;
const CLOCK_TICK_MS = 1000;

export interface LiveMigrationProgress {
  snapshot: Snapshot;
  sourceCounts: Counts | null;
}

export interface BatchRestartResult {
  restarted: number;
  errors: Array<{ id: string; error: string }>;
}

type GlobalEventStream = Pick<ReturnType<typeof createGlobalEventSource>, "events" | "destroy">;

interface BatchTimers {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

export interface BatchDetailOptions {
  getData(): PageData;
  getCredentialSettings(): CredentialSettings;
  /** The current page URL; only its query string is read. */
  getSearchParams(): { toString(): string };
  invalidateAll(): Promise<void>;
  goto(url: string, options: { reset: false }): Promise<void>;
  /** Reloads a scoped page through its grant check; returns a stop function. */
  watchScopedPage(): () => void;
  scrollToTop?: () => void;
  fetch?: typeof fetch;
  openEventStream?: () => GlobalEventStream;
  now?: () => number;
  timers?: BatchTimers;
}

const browserTimers: BatchTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle),
};

function plural(count: number, noun: string): string {
  return `${noun}${count === 1 ? "" : "s"}`;
}

/** Whether GHES migrations from this source run one at a time, so a failure holds the queue. */
function serializesGhesBatches(provider: SourceProvider): boolean {
  const route = getSourceProviderAdapter(provider).ghes;
  return route.status === "supported" && route.serializesBatches;
}

/**
 * State and actions behind the batch detail page: progress totals, live
 * per-migration snapshots, and the cancel-all and restart dialogs.
 */
export class BatchDetailController {
  readonly cancel = new ConfirmAction("Cancellation request failed");
  readonly restart = new ConfirmAction("Restart request failed");
  readonly restartForm: ReturnType<typeof createMigrationForm>;

  now = $state(Date.now());
  restartResult = $state<BatchRestartResult | null>(null);

  private eventStream = $state.raw<GlobalEventStream | null>(null);
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly timers: BatchTimers;

  constructor(private readonly options: BatchDetailOptions) {
    this.timers = options.timers ?? browserTimers;
    this.now = this.currentTime();
    this.restartForm = createMigrationForm(() => envAuthFlags(this.credentials));
  }

  private get data(): PageData {
    return this.options.getData();
  }

  private get credentials(): CredentialSettings {
    return this.options.getCredentialSettings();
  }

  private currentTime(): number {
    return (this.options.now ?? Date.now)();
  }

  get batch(): PageData["batch"] {
    return this.data.batch;
  }

  get scoped(): boolean {
    return this.data.scoped;
  }

  get envAuth() {
    return envAuthFlags(this.credentials);
  }

  get allowCredentialOverride(): boolean {
    return this.credentials.allowCredentialOverride ?? true;
  }

  /** A serialized GHES queue waits while an earlier migration failed or needs review. */
  get queueBlocked(): boolean {
    const batch = this.batch;
    return (
      !batch.mixedRoute &&
      serializesGhesBatches(batch.sourceProvider) &&
      batch.targetPlatform === "ghes" &&
      batch.queuedCount > 0 &&
      (batch.failedCount > 0 || batch.reconciliationRequiredCount > 0)
    );
  }

  get activeCount(): number {
    const batch = this.batch;
    return batch.queuedCount + batch.pendingCount + batch.runningCount + batch.cancellingCount;
  }

  get isActive(): boolean {
    return this.activeCount > 0;
  }

  get resolvedCount(): number {
    const batch = this.batch;
    return (
      batch.succeededCount +
      batch.failedCount +
      batch.cancelledCount +
      batch.reconciliationRequiredCount
    );
  }

  get percentComplete(): number {
    const total = this.batch.totalCount;
    return total > 0 ? Math.round((this.resolvedCount / total) * 100) : 0;
  }

  get restartableCount(): number {
    return this.data.restartableCount;
  }

  get restartLabel(): string {
    const { failedCount, cancelledCount } = this.batch;
    if (failedCount > 0 && cancelledCount > 0) {
      return `Restart ${this.restartableCount} Failed/Cancelled`;
    }
    return cancelledCount > 0
      ? `Restart ${this.restartableCount} Cancelled`
      : `Restart ${this.restartableCount} Failed`;
  }

  get restartSubmitLabel(): string {
    return `Restart ${this.restartableCount} ${plural(this.restartableCount, "Migration")}`;
  }

  get restartSummaryNoun(): string {
    return plural(this.restartableCount, "migration");
  }

  get cancelSubmitLabel(): string {
    return `Cancel ${this.activeCount} ${plural(this.activeCount, "Migration")}`;
  }

  get activeMigrationNoun(): string {
    return plural(this.activeCount, "migration");
  }

  get showsActions(): boolean {
    return !this.scoped && (this.restartableCount > 0 || this.isActive);
  }

  get sourcePlatform() {
    return getSourceProviderAdapter(this.batch.sourceProvider).sourcePlatform(
      this.batch.sourceApiUrl,
    );
  }

  get targetPlatform() {
    return getTargetPlatformPresentation(this.batch.targetPlatform);
  }

  get migrations(): PageData["migrations"] {
    return this.data.migrations;
  }

  get sortedMigrations(): Migration[] {
    return [...this.migrations.data].sort(
      (left, right) => STATE_SORT_ORDER[left.state] - STATE_SORT_ORDER[right.state],
    );
  }

  /** The latest streamed snapshot of each migration, keyed by migration ID. */
  get liveById(): Record<string, LiveMigrationProgress> {
    const live: Record<string, LiveMigrationProgress> = {};
    for (const event of this.eventStream?.events ?? []) {
      if (event.eventType !== "snapshot") continue;
      live[event.migrationId] = {
        snapshot: event.payload.progress.current,
        sourceCounts: event.payload.sourceCounts,
      };
    }
    return live;
  }

  /**
   * Start live updates: environment auth defaults for the restart form, the
   * global event stream (or grant-checked polling on a scoped page), and the
   * clock that ages each card. Returns the teardown.
   */
  mount(): () => void {
    this.restartForm.initAuthModes();
    const stopPoll = this.scoped ? this.options.watchScopedPage() : undefined;
    if (!this.scoped) {
      this.eventStream = (this.options.openEventStream ?? createGlobalEventSource)();
    }
    const tick = this.timers.setInterval(() => {
      this.now = this.currentTime();
    }, CLOCK_TICK_MS);
    return () => {
      this.timers.clearInterval(tick);
      stopPoll?.();
      this.eventStream?.destroy();
      this.clearRefreshTimer();
    };
  }

  /** Reload the page shortly after the newest streamed event, once per burst. */
  scheduleRefreshForLatestEvent(): void {
    const latestEvent = this.eventStream?.events.at(-1);
    if (!latestEvent) return;
    this.clearRefreshTimer();
    this.refreshTimer = this.timers.setTimeout(() => {
      this.refreshTimer = null;
      void this.options.invalidateAll();
    }, REFRESH_DEBOUNCE_MS);
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) this.timers.clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
  }

  private request(input: string, init?: RequestInit): Promise<Response> {
    return (this.options.fetch ?? fetch)(input, init);
  }

  openCancel(): void {
    this.cancel.show({ clearError: true });
  }

  confirmCancelAll(): Promise<void> {
    return this.cancel.submit(async () => {
      const response = await this.request(`/api/migrate/batches/${this.batch.id}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        return readApiErrorReason(response, `Failed to cancel batch: HTTP ${response.status}`);
      }
      await this.options.invalidateAll();
      this.cancel.close();
      return null;
    });
  }

  openRestart(): void {
    this.restart.show({ clearError: true });
    this.restartResult = null;
    this.restartForm.reset();
  }

  /** Restart the batch's failed and cancelled work; the form stays open while any restart failed. */
  async submitRestart(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    this.restartResult = null;
    await this.restart.submit(async () => {
      const response = await this.request(`/api/migrate/batches/${this.batch.id}/restart`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(this.restartForm.buildPayload()),
      });
      if (!response.ok) {
        return readApiErrorReason(response, `Failed to restart batch: HTTP ${response.status}`);
      }
      this.restartResult = (await response.json()) as BatchRestartResult;
      await this.options.invalidateAll();
      if (this.restartResult?.errors.length === 0) this.restart.close();
      return null;
    });
  }

  async goToPage(nextPage: number): Promise<void> {
    const params = new URLSearchParams(this.options.getSearchParams().toString());
    params.set("page", String(nextPage));
    await this.options.goto(`?${params.toString()}`, { reset: false });
    (this.options.scrollToTop ?? (() => window.scrollTo(0, 0)))();
  }
}
