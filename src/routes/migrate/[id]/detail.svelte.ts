import type { SubmitFunction } from "$app/forms";
import { readApiErrorReason } from "$lib/api-error";
import { ConfirmAction } from "$lib/confirm-action.svelte";
import type { UsedIconName } from "$lib/icons.generated";
import { createMigrationEventSource, refreshMigrations } from "$lib/migrate/live.svelte";
import { STATE_LABELS } from "$lib/migrate/migration-display";
import { createMigrationForm } from "$lib/migrate/migration-form.svelte";
import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type {
  Counts,
  FailureDetail,
  IdentityDecisionsNeeded,
  Migration,
  MigrationEvent,
  Phase,
  Progress,
} from "$lib/migrate/types";
import { isActiveMigrationState, isRestartableMigrationState } from "$lib/migration-state";
import { getTargetPlatformPresentation, supportsMigrationTarget } from "$lib/migration-target";
import { getSourceProviderAdapter, sourceBaseUrl, sourceProjectUrl } from "$lib/source-provider";
import type { ActionData, PageData } from "./$types";

export interface StatePresentation {
  label: string;
  text: string;
  accent: string;
  dot: string;
  pulse: boolean;
}

// Class names stay literal so Tailwind's source scan generates them.
const STATE_PRESENTATION: Record<Migration["state"], StatePresentation> = {
  queued: {
    label: STATE_LABELS.queued,
    text: "text-violet-400",
    accent: "bg-violet-500",
    dot: "bg-violet-400",
    pulse: false,
  },
  pending: {
    label: STATE_LABELS.pending,
    text: "text-yellow-400",
    accent: "bg-yellow-500",
    dot: "bg-yellow-400",
    pulse: false,
  },
  running: {
    label: STATE_LABELS.running,
    text: "text-green-400",
    accent: "bg-green-500",
    dot: "bg-green-400",
    pulse: true,
  },
  cancelling: {
    label: STATE_LABELS.cancelling,
    text: "text-cyan-400",
    accent: "bg-cyan-500",
    dot: "bg-cyan-400",
    pulse: true,
  },
  succeeded: {
    label: STATE_LABELS.succeeded,
    text: "text-green-400",
    accent: "bg-green-500",
    dot: "bg-green-400",
    pulse: false,
  },
  failed: {
    label: STATE_LABELS.failed,
    text: "text-red-400",
    accent: "bg-red-500",
    dot: "bg-red-400",
    pulse: false,
  },
  cancelled: {
    label: STATE_LABELS.cancelled,
    text: "text-gray-400",
    accent: "bg-gray-500",
    dot: "bg-gray-400",
    pulse: false,
  },
  awaiting_verification: {
    label: STATE_LABELS.awaiting_verification,
    text: "text-orange-400",
    accent: "bg-orange-500",
    dot: "bg-orange-400",
    pulse: false,
  },
  reconciliation_required: {
    label: "Review required",
    text: "text-orange-400",
    accent: "bg-orange-500",
    dot: "bg-orange-400",
    pulse: false,
  },
};

// Executor steps that run after a pipeline phase finished but before the next one
// starts; the rail shows them as a handoff from the completed phase.
const HANDOFF_AFTER = new Map<string, Phase>([
  ["archive_ready", "EXPORTING"],
  ["transferring", "EXPORTING"],
  ["preparing", "EXPORTING"],
  ["mapping", "EXPORTING"],
  ["auditing", "IMPORTING_METADATA"],
  ["unlocking", "IMPORTING_METADATA"],
]);

const POLL_INTERVAL_MS = 5000;
const EVENT_LOG_LIMIT = 1000;
const COPIED_FLASH_MS = 1500;

export interface PipelineHandoff {
  completed: Phase;
  operation: string;
}

export type MigrationPrimaryAction = "cancel" | "review" | "restart" | null;
export type CompletionResource = [label: string, count: number, icon: UsedIconName];

type MigrationEventStream = Pick<
  ReturnType<typeof createMigrationEventSource>,
  "events" | "destroy"
>;

interface DetailTimers {
  setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
  setTimeout(callback: () => void, ms: number): unknown;
}

export interface MigrationDetailOptions {
  getData(): PageData;
  getForm(): ActionData | null | undefined;
  invalidateAll(): Promise<void>;
  /** Reloads a scoped page through its grant check; returns a stop function. */
  watchScopedPage(): () => void;
  fetch?: typeof fetch;
  refreshMigrationList?: () => Promise<boolean>;
  openEventStream?: (migrationId: string, afterEventId?: number) => MigrationEventStream;
  writeClipboard?: (text: string) => Promise<void>;
  timers?: DetailTimers;
}

const browserTimers: DetailTimers = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
};

/**
 * State and actions behind the migration detail page: the live event log and
 * pipeline position, status polling, and the cancel, restart and remote-status
 * review dialogs.
 */
export class MigrationDetailController {
  readonly cancel = new ConfirmAction("Cancellation request failed");
  readonly restart = new ConfirmAction("Restart request failed");
  readonly reconciliation = new ConfirmAction("Status review failed");
  readonly restartForm: ReturnType<typeof createMigrationForm>;

  eventLog = $state<MigrationEvent[]>([]);
  currentPhase = $state<Phase>("PENDING_VALIDATION");
  handoff = $state<PipelineHandoff | null>(null);
  latestProgress = $state<Progress | null>(null);
  sourceCounts = $state<Counts | null>(null);
  failureDetail = $state<FailureDetail | null>(null);
  countsSubmitting = $state(false);
  copiedId = $state(false);

  private polledMigration = $state<Migration | null>(null);
  private eventStream = $state.raw<MigrationEventStream | null>(null);
  private lastProcessedId = $state<number | undefined>(undefined);
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  // Bumped by each status request and by a restart, so a slower earlier response is dropped.
  private pollSequence = 0;
  private readonly timers: DetailTimers;

  constructor(private readonly options: MigrationDetailOptions) {
    this.timers = options.timers ?? browserTimers;
    this.restartForm = createMigrationForm();
  }

  private get data(): PageData {
    return this.options.getData();
  }

  private request(input: string, init?: RequestInit): Promise<Response> {
    return (this.options.fetch ?? fetch)(input, init);
  }

  private refreshMigrationList(): Promise<boolean> {
    return (this.options.refreshMigrationList ?? refreshMigrations)();
  }

  private openEventStream(migrationId: string, afterEventId?: number): MigrationEventStream {
    return (this.options.openEventStream ?? createMigrationEventSource)(migrationId, afterEventId);
  }

  /** The polled migration when it belongs to the page's migration, else the loaded one. */
  get migration(): Migration {
    const polled = this.polledMigration;
    return polled?.id === this.data.migration.id ? polled : this.data.migration;
  }

  get scoped(): boolean {
    return this.data.scoped;
  }

  get savedInsecureSourceTls(): boolean {
    return tryParsePersistedRequestOptions(this.migration.requestOptions)?.noSslVerify === true;
  }

  get restartSupported(): boolean {
    const migration = this.migration;
    return (
      !this.data.groupedRepositoryCount &&
      !this.data.manualReview &&
      getSourceProviderAdapter(migration.sourceProvider).capabilities.restart &&
      supportsMigrationTarget(migration.sourceProvider, migration.targetPlatform)
    );
  }

  get sourcePlatform() {
    const migration = this.migration;
    return getSourceProviderAdapter(migration.sourceProvider).sourcePlatform(
      migration.sourceApiUrl,
    );
  }

  get targetPlatform() {
    return getTargetPlatformPresentation(this.migration.targetPlatform);
  }

  get cancelPhrase(): string {
    return `${this.migration.sourceOrg}/${this.migration.sourceRepo}`;
  }

  get reconciliationPhrase(): string {
    return `${this.migration.targetOrg}/${this.migration.targetRepo}`;
  }

  get isActive(): boolean {
    return isActiveMigrationState(this.migration.state);
  }

  get isRestartable(): boolean {
    return this.restartSupported && isRestartableMigrationState(this.migration.state);
  }

  /** The one header action the current state and the viewer's grants allow. */
  get primaryAction(): MigrationPrimaryAction {
    if (this.isActive && this.data.canCancel) return "cancel";
    if (!this.scoped && this.migration.state === "reconciliation_required") return "review";
    if (this.isRestartable && this.data.canRestart) return "restart";
    return null;
  }

  get waitingForReview(): boolean {
    return (
      this.migration.state === "queued" &&
      !!(this.data.waitingForReview || this.data.blockers?.length)
    );
  }

  get reviewBlockers(): string[] {
    return this.data.blockers ?? [];
  }

  /** What confirming the remote status leads to, as the review dialog explains it. */
  get reconciliationOutcome(): string {
    if (this.data.manualReview) {
      return "Confirmation releases the appliance slot. Verify the import outcome on GHES. Restart is unavailable for this attempt.";
    }
    return this.restartSupported
      ? "Confirmation enables Restart."
      : "Restart remains unavailable for this route.";
  }

  get stateMeta(): StatePresentation {
    return STATE_PRESENTATION[this.migration.state];
  }

  get displayedPhase(): Phase {
    return this.migration.state === "succeeded" ? "SUCCEEDED" : this.currentPhase;
  }

  get pipelineHandoff(): PipelineHandoff | null {
    return this.migration.state === "succeeded" ? null : this.handoff;
  }

  get eventLogEmptyText(): string {
    return this.isActive ? "Waiting for events..." : "No events recorded";
  }

  /** Target counts: recorded on success, otherwise live ones once the importer reports them. */
  get displayTargetCounts(): Counts | null {
    const migration = this.migration;
    if (migration.state === "succeeded") return migration.targetCounts;
    const current = this.latestProgress?.current;
    if (!current?.countsAuthoritative) return migration.targetCounts;
    return {
      commits: current.commits,
      branches: current.branches,
      tags: current.tags,
      issues: current.issues,
      pullRequests: current.pullRequests,
      releases: current.releases,
    };
  }

  get progressSourceCounts(): Counts | null {
    return this.sourceCounts ?? this.migration.sourceCounts;
  }

  /** Counts fetched on demand for this migration's target, when the action returned them. */
  get currentTarget() {
    const form = this.options.getForm();
    return form?.currentTarget?.id === this.migration.id ? form.currentTarget : null;
  }

  get countsError(): string | undefined {
    return this.options.getForm()?.countsError;
  }

  get footerCounts(): Counts | undefined {
    return this.displayTargetCounts ?? this.currentTarget?.counts;
  }

  get completionResources(): CompletionResource[] {
    const counts = this.footerCounts;
    if (!counts) return [];
    return [
      ["Commits", counts.commits, "git-commit"],
      ["Branches", counts.branches, "git-branch"],
      ["Tags", counts.tags, "tag"],
      ["Issues", counts.issues, "issue-opened"],
      ["Pull requests", counts.pullRequests, "git-pull-request"],
      ["Releases", counts.releases, "package"],
    ];
  }

  /**
   * The users and teams this attempt stopped for before any GHES import call,
   * from the executor's step event after the last restart. Scoped pages never
   * receive the names, and Mappings is an administrator page.
   */
  get decisionsNeeded(): IdentityDecisionsNeeded | null {
    if (this.scoped || this.migration.state !== "failed") return null;
    for (let index = this.eventLog.length - 1; index >= 0; index--) {
      const event = this.eventLog[index];
      if (event?.eventType === "restart") return null;
      if (event?.eventType === "step" && event.payload.identityDecisions)
        return event.payload.identityDecisions;
    }
    return null;
  }

  /** The header status: a decision stop names its count instead of only "Failed". */
  get statusLabel(): string {
    const decisions = this.decisionsNeeded;
    if (!decisions) return this.stateMeta.label;
    return `${STATE_LABELS.failed}: ${decisions.count} decision${decisions.count === 1 ? "" : "s"} needed`;
  }

  /** One sentence per name that already exists on GHES, in the order GHES reported them. */
  get decisionLines(): string[] {
    const decisions = this.decisionsNeeded;
    if (!decisions) return [];
    const host = new URL(sourceBaseUrl(this.migration.targetApiUrl)).host;
    return decisions.names.map(({ kind, name, reserved }) =>
      reserved
        ? `${name} is reserved on ${host}.`
        : kind === "team"
          ? `${name} already exists in ${this.migration.targetOrg}.`
          : `${name} already exists on ${host}.`,
    );
  }

  /** Mappings opened on this migration's target and organization. */
  get mappingsUrl(): string {
    const { targetProfileId, targetOrg } = this.migration;
    return `/mannequins?${new URLSearchParams({ target: targetProfileId, org: targetOrg })}`;
  }

  get failureView(): "detail" | "recorded" | null {
    if (this.migration.state !== "failed" || this.decisionsNeeded) return null;
    if (this.failureDetail) return "detail";
    return this.migration.failureReason ? "recorded" : null;
  }

  get sourceRepoUrl(): string {
    const migration = this.migration;
    return sourceProjectUrl(
      migration.sourceProvider,
      migration.sourceApiUrl,
      migration.sourceOrg,
      migration.sourceRepo,
    );
  }

  get targetRepoUrl(): string {
    const migration = this.migration;
    return `${sourceBaseUrl(migration.targetApiUrl)}/${migration.targetOrg}/${migration.targetRepo}`;
  }

  get eventLogDownloadLabel(): string {
    return this.scoped ? "Download recent event log" : "Download full event log";
  }

  /**
   * Start following the loaded migration: replay its recorded events, then (for
   * an unscoped page) stream new ones while it is active and poll its status.
   * Runs again whenever the page loads another migration; returns the teardown.
   */
  followMigration(): (() => void) | undefined {
    const data = this.data;
    this.pollSequence += 1;
    this.polledMigration = null;
    this.eventLog = [...data.events];
    this.handoff = null;
    this.clearProgress();
    for (const event of data.events) this.applyEvent(event);
    this.lastProcessedId = data.eventCursor || undefined;
    if (data.scoped) return undefined;
    if (isActiveMigrationState(data.migration.state)) {
      this.eventStream = this.openEventStream(data.migration.id, data.eventCursor);
    }
    this.startPolling(data.migration.id);
    return () => this.stopFollowing();
  }

  /** Mount-time setup: a scoped page polls through its grant check instead of streaming. */
  mount(): (() => void) | undefined {
    if (this.scoped) return this.options.watchScopedPage();
    return undefined;
  }

  /** Append streamed events newer than the last one applied, and apply them in order. */
  applyStreamedEvents(): void {
    const events = this.eventStream?.events;
    if (!events?.length) return;
    const startIndex = this.firstUnappliedIndex(events);
    if (startIndex === -1) return;
    for (const event of events.slice(startIndex)) {
      this.eventLog = [...this.eventLog.slice(-(EVENT_LOG_LIMIT - 1)), event];
      this.applyEvent(event);
    }
    const lastEvent = events.at(-1);
    if (lastEvent?.id !== undefined) this.lastProcessedId = lastEvent.id;
  }

  private firstUnappliedIndex(events: MigrationEvent[]): number {
    const lastId = this.lastProcessedId;
    if (lastId === undefined) return 0;
    return events.findIndex((event) => event.id !== undefined && event.id > lastId);
  }

  private stopFollowing(): void {
    this.stopPolling();
    this.eventStream?.destroy();
    this.eventStream = null;
  }

  private clearProgress(): void {
    this.currentPhase = "PENDING_VALIDATION";
    this.latestProgress = null;
    this.sourceCounts = null;
    this.failureDetail = null;
  }

  private applyEvent(event: MigrationEvent): void {
    if (event.phase) {
      this.currentPhase = event.phase;
      this.handoff = null;
    }
    if (event.eventType === "step" && event.payload.executorPhase) {
      const completed = HANDOFF_AFTER.get(event.payload.executorPhase);
      if (completed) this.handoff = { completed, operation: event.payload.message };
    }
    this.applyEventOutcome(event);
  }

  private applyEventOutcome(event: MigrationEvent): void {
    if (event.eventType === "snapshot" || event.eventType === "complete") {
      this.latestProgress = event.payload.progress;
      if (event.payload.sourceCounts) this.sourceCounts = event.payload.sourceCounts;
    } else if (event.eventType === "failure" && event.payload.detail) {
      this.failureDetail = event.payload.detail;
    } else if (event.eventType === "restart") {
      this.handoff = null;
      this.clearProgress();
    }
  }

  private startPolling(migrationId = this.migration.id): void {
    this.stopPolling();
    this.pollInterval = this.timers.setInterval(
      () => void this.pollStatus(migrationId),
      POLL_INTERVAL_MS,
    );
  }

  private stopPolling(): void {
    if (this.pollInterval) this.timers.clearInterval(this.pollInterval);
    this.pollInterval = null;
  }

  /**
   * One status poll. A queued GHES migration may be waiting on another one, and
   * one that turns to review-required changes the page's blockers, so both
   * reload the page data instead of patching the migration.
   */
  private async pollStatus(migrationId: string): Promise<void> {
    if (
      this.migration.state === "awaiting_verification" ||
      this.data.verification?.status === "unlocking" ||
      (this.migration.targetPlatform === "ghes" && this.migration.state === "queued")
    ) {
      await this.options.invalidateAll();
      return;
    }
    const previousState = this.migration.state;
    await this.refreshMigration(migrationId);
    const migration = this.migration;
    if (
      migration.targetPlatform === "ghes" &&
      previousState !== migration.state &&
      (migration.state === "reconciliation_required" || migration.state === "awaiting_verification")
    ) {
      await this.options.invalidateAll();
      return;
    }
    if (!isActiveMigrationState(migration.state)) this.stopPolling();
  }

  private async refreshMigration(migrationId = this.migration.id): Promise<boolean> {
    const sequence = ++this.pollSequence;
    const response = await this.request(`/api/migrate/${migrationId}`);
    if (!response.ok) return false;
    const next = (await response.json()) as Migration;
    if (this.data.migration.id !== migrationId || sequence !== this.pollSequence) return false;
    this.polledMigration = next;
    return true;
  }

  private resumeEventLog(): void {
    this.eventStream?.destroy();
    this.eventStream = this.openEventStream(this.migration.id, this.lastProcessedId ?? 0);
  }

  confirmCancel(): Promise<void> {
    return this.cancel.submit(async () => {
      const response = await this.request(`/api/migrate/${this.migration.id}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        return readApiErrorReason(response, `Failed to cancel migration: HTTP ${response.status}`);
      }
      if (this.scoped) await this.options.invalidateAll();
      else if (!(await this.refreshMigration())) {
        return "Cancellation was accepted, but migration state could not be refreshed";
      }
      if (!this.scoped) void this.refreshMigrationList();
      this.cancel.close();
      return null;
    });
  }

  confirmReconciliation(): Promise<void> {
    return this.reconciliation.submit(async () => {
      const response = await this.request(`/api/migrate/${this.migration.id}/confirm-restart`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation: this.reconciliationPhrase }),
      });
      if (!response.ok) return readApiErrorReason(response);
      this.polledMigration = (await response.json().catch(() => ({}))) as Migration;
      this.reconciliation.close();
      this.resumeEventLog();
      void this.refreshMigrationList();
      return null;
    });
  }

  openRestart(): void {
    this.restart.show({ clearError: true });
    this.restartForm.reset(this.data.visibility?.preselected);
  }

  async submitRestart(event?: SubmitEvent): Promise<void> {
    event?.preventDefault();
    await this.restart.submit(async () => {
      const response = await this.request(`/api/migrate/${this.migration.id}/restart`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // A scoped restart reuses the assigned server credentials and saved options.
        body: JSON.stringify(
          this.scoped
            ? { targetRepoVisibility: this.restartForm.state.targetRepoVisibility }
            : this.restartForm.buildPayload(),
        ),
      });
      if (!response.ok) return readApiErrorReason(response);
      const restarted = (await response.json().catch(() => ({}))) as Migration;
      if (this.scoped) {
        this.restart.close();
        await this.options.invalidateAll();
        return null;
      }
      this.followRestartedMigration(restarted);
      return null;
    });
  }

  private followRestartedMigration(restarted: Migration): void {
    this.pollSequence += 1;
    this.polledMigration = restarted;
    this.restart.close();
    this.clearProgress();
    this.resumeEventLog();
    this.startPolling();
    void this.refreshMigrationList();
  }

  async copyMigrationId(): Promise<void> {
    const id = this.migration.githubMigrationId;
    if (!id) return;
    try {
      await (this.options.writeClipboard ?? ((text) => navigator.clipboard.writeText(text)))(id);
      this.copiedId = true;
      this.timers.setTimeout(() => {
        this.copiedId = false;
      }, COPIED_FLASH_MS);
    } catch {
      // Clipboard access can be unavailable in insecure browser contexts.
    }
  }

  /** Form enhancement for the on-demand target count fetch. */
  readonly enhanceCountsRefresh: SubmitFunction = () => {
    this.countsSubmitting = true;
    return async ({ update }) => {
      try {
        await update();
      } finally {
        this.countsSubmitting = false;
      }
    };
  };
}
