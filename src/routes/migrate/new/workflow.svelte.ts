import { describeRequestFailure, readApiErrorReason } from "$lib/api-error";
import { createMigrationForm } from "$lib/migrate/migration-form.svelte";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import {
  getSourceProviderAdapter,
  type SourceProvider,
  type SourceProviderAdapter,
} from "$lib/source-provider";
import type { PageData } from "./$types";
import {
  parseRepositories,
  requestAuthReady,
  validateDestinationStep,
  validateRepositoriesStep,
  validateSourceAccessStep,
} from "./configure-step";
import { type NameCheckRequest, NameConflicts } from "./name-conflicts.svelte";
import {
  buildLaunchPlan,
  buildMigrationReviewModel,
  buildSubmissionPlan,
  type LaunchPlan,
  type MigrationReviewModel,
  type SubmissionPlan,
} from "./review-step";
import {
  type CapabilityView,
  type ConfiguredSource,
  capabilityForSource,
  configuredSources,
  isGhesTarget,
  supportsConfiguredSource,
  type TargetProfileView,
  targetReadiness,
  targetReadyForSource,
  targetRouteReadiness,
  validateRouteStep,
} from "./route-step";
import {
  MIGRATION_CONFIGURATION_STEPS,
  type MigrationConfigurationStep,
  type MigrationFormIssue,
  type MigrationFormStep,
  type MigrationValidationState,
  type MigrationWorkflowPosition,
  type MigrationWorkflowStage,
  nextWorkflowPosition,
  previousWorkflowPosition,
} from "./workflow-steps";

export { parseRepositories } from "./configure-step";
export {
  buildLaunchPlan,
  buildMigrationReviewModel,
  buildSubmissionPlan,
  type LaunchPlan,
  type MigrationRepositoryMapping,
  type MigrationReviewModel,
  type SubmissionPlan,
} from "./review-step";
export type { TargetProfileView } from "./route-step";
export {
  type MigrationConfigurationStep,
  type MigrationFormIssue,
  type MigrationFormStep,
  type MigrationValidationState,
  type MigrationWorkflowPosition,
  type MigrationWorkflowStage,
  nextWorkflowPosition,
  previousWorkflowPosition,
} from "./workflow-steps";

/** The ID in a launch response, which names the created migration or batch. */
function createdId(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("id" in body)) return null;
  return typeof body.id === "string" && body.id ? body.id : null;
}

const STEP_VALIDATORS: Record<
  MigrationFormStep,
  (state: MigrationValidationState) => MigrationFormIssue[]
> = {
  route: validateRouteStep,
  repositories: validateRepositoriesStep,
  "source-access": validateSourceAccessStep,
  destination: validateDestinationStep,
  options: () => [],
};

/** The issues that keep the operator on a step; empty when it may be left. */
export function validateMigrationStep(
  step: MigrationFormStep,
  state: MigrationValidationState,
): MigrationFormIssue[] {
  return STEP_VALIDATORS[step](state);
}

interface NewMigrationControllerOptions {
  getData(): Partial<PageData>;
  navigate(path: string): void | Promise<void>;
  fetch?: typeof fetch;
}

export class NewMigrationController {
  stage = $state<MigrationWorkflowStage>("route");
  configurationStep = $state<MigrationConfigurationStep>("repositories");
  issues = $state<MigrationFormIssue[]>([]);
  mode = $state<"single" | "batch">("single");
  sourceProvider = $state<SourceProvider | "">("");
  targetProfileId = $state("");
  sourceOrg = $state("");
  sourceRepo = $state("");
  sourceRepoName = $state("");
  targetRepo = $state("");
  overrideSourceOrg = $state(false);
  repoInput = $state("");
  dragOver = $state(false);
  sourceApiUrl = $state("");
  overrideSourceUrl = $state(false);
  targetOrg = $state("");
  overrideTargetOrg = $state(false);
  submitting = $state(false);
  error = $state("");
  productionConfirmationOpen = $state(false);
  /** The batch a partial launch started, while the rest of the list still waits. */
  launched = $state<{ count: number; href: string } | null>(null);

  readonly form: ReturnType<typeof createMigrationForm>;
  /** Names the listed repositories bring that already exist on a GHES destination. */
  readonly names: NameConflicts;
  readonly #fetch: typeof fetch;

  constructor(private readonly options: NewMigrationControllerOptions) {
    this.#fetch = options.fetch ?? fetch;
    this.names = new NameConflicts(this.#fetch);
    this.form = createMigrationForm(() => ({
      sourceEnvApp: this.sourceEnvApp,
      sourceEnvPat: this.sourceEnvPat,
      targetEnvApp: this.targetEnvApp,
      targetEnvPat: this.targetEnvPat,
    }));
    this.form.initAuthModes();
  }

  private get data(): Partial<PageData> {
    return this.options.getData();
  }

  get githubSourceOrgs(): string[] {
    return this.data.formDefaults?.sourceOrgs ?? [];
  }

  get gitlabNamespaces(): string[] {
    return this.data.gitlabNamespaces ?? [];
  }

  get bitbucketCloud(): boolean {
    return this.data.bitbucketSourceApiUrl === BITBUCKET_CLOUD_API_URL;
  }

  get bitbucketProjectKeys(): string[] {
    return this.data.bitbucketProjectKeys ?? [];
  }

  /** The selected source's adapter, or null before a source platform is chosen. */
  get sourceAdapter(): SourceProviderAdapter | null {
    return this.sourceProvider ? getSourceProviderAdapter(this.sourceProvider) : null;
  }

  /** Presentation of the selected source; GitHub's wording until a source is chosen. */
  private get sourcePresentation() {
    return (this.sourceAdapter ?? getSourceProviderAdapter("github")).presentation;
  }

  /** Server-configured connection of each source, as the page data reports it. */
  private get configuredSources(): Record<SourceProvider, ConfiguredSource> {
    return configuredSources(this.data);
  }

  private compatibleTargetProfiles(source: SourceProvider): TargetProfileView[] {
    const configured = this.configuredSources[source];
    return this.configuredTargetProfiles.filter((profile) =>
      supportsConfiguredSource(source, profile, configured),
    );
  }

  get sourceOrgs(): string[] {
    if (!this.sourceProvider) return [];
    return this.configuredSources[this.sourceProvider].namespaces;
  }

  get configuredTargetProfiles(): TargetProfileView[] {
    return (this.data.targetProfiles ?? []) as TargetProfileView[];
  }

  get targetProfiles(): TargetProfileView[] {
    return this.sourceProvider ? this.compatibleTargetProfiles(this.sourceProvider) : [];
  }

  get selectedTargetProfile(): TargetProfileView | undefined {
    return this.targetProfiles.find((profile) => profile.id === this.targetProfileId);
  }

  get selectedTargetCapability(): CapabilityView | undefined {
    return capabilityForSource(this.selectedTargetProfile, this.sourceProvider);
  }

  get selectedTargetReady(): boolean {
    return targetReadyForSource(this.selectedTargetProfile, this.sourceProvider);
  }

  private get selectedTargetIsGhes(): boolean {
    return isGhesTarget(this.selectedTargetProfile);
  }

  targetDisplayName(profile: TargetProfileView): string {
    return isGhesTarget(profile) ? "GitHub Enterprise Server" : profile.displayName;
  }

  targetReadiness(profile: TargetProfileView): string | null {
    return targetReadiness(this.sourceProvider, profile);
  }

  targetRouteReadiness(profile: TargetProfileView): string | null {
    return targetRouteReadiness(this.sourceProvider, profile);
  }

  get targetOrgs(): string[] {
    return this.selectedTargetProfile?.organizations ?? [];
  }

  get hasSourceOrgs(): boolean {
    return this.sourceOrgs.length > 0;
  }

  get hasTargetOrgs(): boolean {
    return this.targetOrgs.length > 0;
  }

  get defaultSourceOrg(): string {
    return this.sourceOrgs[0] ?? "";
  }

  get singleSourceOrg(): boolean {
    return this.sourceOrgs.length === 1;
  }

  /** The batch list; bare names resolve against the namespace only when namespaces are known. */
  private get parsedRepositories() {
    return parseRepositories(this.repoInput, this.hasSourceOrgs ? this.sourceOrg : "");
  }

  get parsedRepos(): string[] {
    return this.parsedRepositories.parsed;
  }

  get normalizedRepos(): string[] {
    return this.parsedRepositories.normalized;
  }

  get validRepos(): string[] {
    return this.parsedRepositories.valid;
  }

  get invalidRepos(): string[] {
    return this.parsedRepositories.invalid;
  }

  get defaultSourceApiUrl(): string {
    return this.configuredSources[this.sourceProvider || "github"].apiUrl;
  }

  get defaultTargetOrg(): string {
    return this.targetOrgs[0] ?? "";
  }

  get singleTargetOrg(): boolean {
    return this.targetOrgs.length === 1;
  }

  get sourceEnvApp(): boolean {
    return this.data.sourceAuth?.mode === "github-app";
  }

  get targetEnvApp(): boolean {
    return this.data.targetAuth?.mode === "github-app";
  }

  get sourceEnvPat(): boolean {
    return !!this.data.sourceAuth?.hasEnvPat;
  }

  get targetEnvPat(): boolean {
    return !!this.data.targetAuth?.hasEnvPat;
  }

  get allowOverride(): boolean {
    return this.data.allowCredentialOverride ?? true;
  }

  get sourceOrgLocked(): boolean {
    return !this.allowOverride && this.hasSourceOrgs;
  }

  get targetOrgLocked(): boolean {
    return !this.allowOverride && this.hasTargetOrgs;
  }

  get activeMigrations(): number {
    return this.data.activeMigrations ?? 0;
  }

  get maxConcurrent(): number {
    return this.data.maxConcurrent ?? 10;
  }

  get atCapacity(): boolean {
    return this.activeMigrations >= this.maxConcurrent;
  }

  /** Whether the selected source accepts credentials supplied with the request. */
  get acceptsRequestSourceCredentials(): boolean {
    return this.sourceAdapter?.capabilities.requestSourceCredentials ?? false;
  }

  get sourceServerAuthed(): boolean {
    const provider = this.sourceProvider || "github";
    if (!getSourceProviderAdapter(provider).capabilities.requestSourceCredentials) {
      const source = this.configuredSources[provider];
      return this.selectedTargetIsGhes ? source.ghesReady : source.ghecReady;
    }
    return (
      (this.sourceEnvApp || this.sourceEnvPat) &&
      (this.form.state.sourceAuthMode === "env-app" || this.form.state.sourceAuthMode === "env-pat")
    );
  }

  get targetServerAuthed(): boolean {
    return this.selectedTargetIsGhes
      ? this.selectedTargetReady
      : (this.targetEnvApp || this.targetEnvPat) &&
          (this.form.state.targetAuthMode === "env-app" ||
            this.form.state.targetAuthMode === "env-pat");
  }

  get sourceReadyForSubmission(): boolean {
    if (!this.acceptsRequestSourceCredentials) return this.sourceServerAuthed;
    return this.sourceServerAuthed || requestAuthReady(this.form.state, "source");
  }

  get targetReadyForSubmission(): boolean {
    if (this.selectedTargetIsGhes) return this.selectedTargetReady;
    return this.targetServerAuthed || requestAuthReady(this.form.state, "target");
  }

  get readyForSubmission(): boolean {
    return this.sourceReadyForSubmission && this.targetReadyForSubmission;
  }

  get sourceIsCloud(): boolean {
    return this.sourceAdapter?.isCloudSourceUrl(this.sourceApiUrl) ?? false;
  }

  private get formSource() {
    return this.sourcePresentation.formSource[this.sourceIsCloud ? "cloud" : "selfHosted"];
  }

  get sourcePlatformLabel(): string {
    return this.sourceAdapter ? this.formSource.label : "Source platform";
  }

  get sourceIcon() {
    return this.formSource.icon;
  }

  /** Bitbucket Cloud names its namespace a workspace rather than a project. */
  private get usesCloudWorkspace(): boolean {
    return (
      this.sourceApiUrl === BITBUCKET_CLOUD_API_URL &&
      (this.sourceAdapter?.isCloudSourceUrl(this.sourceApiUrl) ?? false)
    );
  }

  get sourceNamespaceLabel(): string {
    return this.usesCloudWorkspace ? "Workspace" : this.sourcePresentation.namespaceField;
  }

  get sourceNamespacePlaceholder(): string {
    return this.usesCloudWorkspace ? "workspace" : this.sourcePresentation.namespacePlaceholder;
  }

  /** Namespace kind a bare repository name in a batch list is resolved against. */
  get sourceNamespacePrefix(): string {
    return this.usesCloudWorkspace ? "workspace" : this.sourcePresentation.namespacePrefix;
  }

  get sourceHost(): string {
    const raw = this.sourceApiUrl.trim();
    if (!raw) return "";
    try {
      return new URL(raw).host;
    } catch {
      return raw;
    }
  }

  get effectiveSourceRepo(): string {
    return this.hasSourceOrgs ? `${this.sourceOrg}/${this.sourceRepoName.trim()}` : this.sourceRepo;
  }

  get sourceBareName(): string {
    if (this.hasSourceOrgs) return this.sourceRepoName.trim();
    return this.sourceRepo.includes("/")
      ? (this.sourceRepo.split("/").at(-1) ?? "")
      : this.sourceRepo;
  }

  get derivedTargetRepo(): string {
    return this.targetRepo || this.sourceBareName;
  }

  get workflowPosition(): MigrationWorkflowPosition {
    return { stage: this.stage, configurationStep: this.configurationStep };
  }

  /** The chosen destination among all configured ones, compatible with the source or not. */
  private get configuredTarget(): TargetProfileView | undefined {
    return this.configuredTargetProfiles.find((profile) => profile.id === this.targetProfileId);
  }

  get validationState(): MigrationValidationState {
    const configuredTarget = this.configuredTarget;
    const source = this.sourceProvider;
    return {
      mode: this.mode,
      sourceProvider: source,
      targetProfileId: this.targetProfileId,
      targetProfileAvailable: !!configuredTarget,
      targetProfileCompatible:
        !!source &&
        !!configuredTarget &&
        supportsConfiguredSource(source, configuredTarget, this.configuredSources[source]),
      targetProfileExecutionReady: !isGhesTarget(configuredTarget) || this.selectedTargetReady,
      hasSourceNamespaces: this.hasSourceOrgs,
      sourceNamespace: this.sourceOrg,
      sourceRepository: this.sourceRepo,
      sourceRepositoryName: this.sourceRepoName,
      repositoryInput: this.repoInput,
      validRepositories: this.validRepos,
      invalidRepositories: this.invalidRepos,
      sourceApiUrl: this.sourceApiUrl,
      sourceAuthReady: this.sourceReadyForSubmission,
      targetOrganization: this.targetOrg,
      targetAuthReady: this.targetReadyForSubmission,
    };
  }

  get reviewModel(): MigrationReviewModel {
    return buildMigrationReviewModel({
      mode: this.mode,
      sourceRepository: this.effectiveSourceRepo,
      targetOrganization: this.targetOrg,
      targetRepository: this.derivedTargetRepo,
      repositories: this.validRepos,
      activeMigrations: this.activeMigrations,
      maxConcurrent: this.maxConcurrent,
    });
  }

  /** The repositories the review stage lists: the one repository, or the valid batch list. */
  private get reviewRepositories(): string[] {
    return this.mode === "single" ? [this.effectiveSourceRepo] : this.validRepos;
  }

  /** The host of the selected destination, as the name check names it. */
  get targetHost(): string {
    const webUrl = this.selectedTargetProfile?.webUrl;
    return webUrl && URL.canParse(webUrl) ? new URL(webUrl).host : "";
  }

  /** The name check for this review, or null for a destination that has none. */
  private get nameCheckRequest(): NameCheckRequest | null {
    if (!this.selectedTargetIsGhes || !this.sourceProvider) return null;
    return {
      sourceProvider: this.sourceProvider,
      sourceApiUrl: this.sourceApiUrl || undefined,
      targetProfileId: this.targetProfileId,
      targetOrg: this.targetOrg,
      repos: this.reviewRepositories,
    };
  }

  /** What the launch action starts now; repositories with undecided names wait. */
  get launchPlan(): LaunchPlan {
    return buildLaunchPlan({
      repositories: this.reviewRepositories,
      label: this.reviewModel.launchLabel,
      check: this.names.check,
      host: this.targetHost,
    });
  }

  /** Checks names when review opens. Only a GHES destination has names to decide before import. */
  private checkNames(): void {
    if (this.stage !== "review") return;
    this.launched = null;
    const request = this.nameCheckRequest;
    if (request) void this.names.run(request);
    else this.names.clear();
  }

  private setWorkflowPosition(position: MigrationWorkflowPosition): void {
    this.stage = position.stage;
    this.configurationStep = position.configurationStep;
  }

  validateStep(step: MigrationFormStep): MigrationFormIssue[] {
    return validateMigrationStep(step, this.validationState);
  }

  goForward(): boolean {
    if (this.stage === "review") return false;
    const step: MigrationFormStep = this.stage === "route" ? "route" : this.configurationStep;
    this.issues = this.validateStep(step);
    if (this.issues.length > 0) return false;
    this.setWorkflowPosition(nextWorkflowPosition(this.workflowPosition));
    this.checkNames();
    return true;
  }

  goBack(): boolean {
    if (this.stage === "route") return false;
    this.issues = [];
    this.setWorkflowPosition(previousWorkflowPosition(this.workflowPosition));
    return true;
  }

  goToRoute(): void {
    this.issues = [];
    this.stage = "route";
    this.configurationStep = "repositories";
  }

  goToConfigurationStep(step: MigrationConfigurationStep): boolean {
    if (this.stage === "route") return false;
    const currentIndex =
      this.stage === "review"
        ? MIGRATION_CONFIGURATION_STEPS.length - 1
        : MIGRATION_CONFIGURATION_STEPS.indexOf(this.configurationStep);
    const targetIndex = MIGRATION_CONFIGURATION_STEPS.indexOf(step);
    for (let index = currentIndex; index < targetIndex; index += 1) {
      const candidate = MIGRATION_CONFIGURATION_STEPS[index]!;
      this.issues = this.validateStep(candidate);
      if (this.issues.length > 0) {
        this.stage = "configure";
        this.configurationStep = candidate;
        return false;
      }
    }
    this.issues = [];
    this.stage = "configure";
    this.configurationStep = step;
    return true;
  }

  selectSourceProvider(provider: SourceProvider): void {
    this.sourceProvider = provider;
    const compatibleTargets = this.compatibleTargetProfiles(provider);
    if (
      this.targetProfileId &&
      !compatibleTargets.some((profile) => profile.id === this.targetProfileId)
    ) {
      this.targetProfileId = "";
      this.targetOrg = "";
    }
    this.sourceApiUrl = this.defaultSourceApiUrl;
    this.sourceOrg = this.sourceOrgs[0] ?? "";
    this.overrideSourceOrg = false;
    this.overrideSourceUrl = false;
    this.issues = [];
  }

  selectTargetProfile(profileId: string): void {
    this.targetProfileId = profileId;
    const profile = this.configuredTargetProfiles.find((candidate) => candidate.id === profileId);
    this.targetOrg = profile?.organizations[0] ?? "";
    this.overrideTargetOrg = false;
    this.issues = [];
  }

  handleTargetProfileChange(event: Event): void {
    this.selectTargetProfile((event.currentTarget as HTMLSelectElement).value);
  }

  handleDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragOver = false;
    const file = event.dataTransfer?.files[0];
    if (file) this.readFile(file);
  }

  handleFileInput(event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) this.readFile(file);
  }

  readFile(file: File): void {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? "");
      this.repoInput = this.repoInput ? `${this.repoInput}\n${text}` : text;
    };
    reader.readAsText(file);
  }

  async handleSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (this.form.state.migrationMode === "production") {
      this.productionConfirmationOpen = true;
      return;
    }
    await this.submitMigration();
  }

  async confirmProductionLaunch(): Promise<void> {
    if (this.form.state.migrationMode !== "production") {
      this.productionConfirmationOpen = false;
      return;
    }
    await this.submitMigration();
  }

  private submissionPlan(sourceProvider: SourceProvider): SubmissionPlan {
    return buildSubmissionPlan({
      mode: this.mode,
      commonFields: {
        ...this.form.buildPayload(),
        sourceProvider,
        sourceApiUrl: this.sourceApiUrl || undefined,
        targetProfileId: this.targetProfileId,
      },
      sourceRepo: this.effectiveSourceRepo,
      targetOrg: this.targetOrg,
      targetRepo: this.derivedTargetRepo,
      repositories: this.launchPlan.repositories,
    });
  }

  private async submitMigration(): Promise<void> {
    this.error = "";
    const sourceProvider = this.sourceProvider;
    if (!sourceProvider) {
      this.error = "Choose a source platform before starting the migration.";
      return;
    }
    if (this.mode === "batch" && this.validRepos.length === 0) {
      this.error = "No valid repositories to migrate. Each line should be in org/repo format.";
      return;
    }
    if (this.launchPlan.blocked) {
      this.error = `${this.launchPlan.status}.`;
      return;
    }
    this.submitting = true;
    try {
      await this.launch(this.submissionPlan(sourceProvider));
    } catch (error) {
      this.error = describeRequestFailure(error, "Migration request failed");
    } finally {
      this.submitting = false;
    }
  }

  /**
   * Send the launch request and open the created migration or batch. After a
   * partial launch the page stays on review instead: the waiting repositories
   * remain listed, so deciding their names and launching again starts them.
   */
  private async launch(plan: SubmissionPlan): Promise<void> {
    const { repositories, waiting } = this.launchPlan;
    const response = await this.#fetch(plan.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(plan.body),
    });
    if (!response.ok) {
      this.error = await readApiErrorReason(response);
      return;
    }
    const id = createdId(await response.json());
    if (!id) throw new Error("Migration response did not include an ID");
    if (waiting.length === 0) {
      await this.options.navigate(plan.destination(id));
      return;
    }
    this.launched = { count: repositories.length, href: plan.destination(id) };
    this.productionConfirmationOpen = false;
    this.repoInput = waiting.join("\n");
    this.names.keep(waiting);
  }
}
