import { describeRequestFailure, readApiErrorReason } from "$lib/api-error";
import { createMigrationForm } from "$lib/migrate/migration-form.svelte";
import { MAX_PROFILE_PLAN_REPOS } from "$lib/profile/migration-plan";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import {
  getMigrationExecutor,
  getSourceProviderAdapter,
  type SourceProvider,
  type SourceProviderAdapter,
  supportsGroupedImports,
} from "$lib/source-provider";
import type { PageData } from "./$types";
import {
  parseRepositories,
  validateDestinationStep,
  validateRepositoriesStep,
  validateSourceAccessStep,
} from "./configure-step";
import {
  buildMigrationReviewModel,
  buildSubmissionPlan,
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
  buildMigrationReviewModel,
  buildSubmissionPlan,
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

export class ProjectPickerState {
  query = $state("");
  repoQuery = $state("");
  open = $state("");
  visible = $state(5);
}

export class NewMigrationController {
  stage = $state<MigrationWorkflowStage>("route");
  configurationStep = $state<MigrationConfigurationStep>("repositories");
  issues = $state<MigrationFormIssue[]>([]);
  assignedRoute = $state<string>();
  groupRepositories = $state(true);
  holdForVerification = $state(false);
  mode = $state<"single" | "batch">("batch");
  sourceProvider = $state<SourceProvider | "">("");
  targetProfileId = $state("");
  sourceOrg = $state("");
  sourceRepo = $state("");
  sourceRepoName = $state("");
  targetRepo = $state("");
  overrideSourceOrg = $state(false);
  repoInput = $state("");
  batchInput = $state<"projects" | "pastedList">();
  pickedRepos = $state<string[]>([]);
  projectPicker = $state(new ProjectPickerState());
  dragOver = $state(false);
  sourceApiUrl = $state("");
  targetOrg = $state("");
  overrideTargetOrg = $state(false);
  submitting = $state(false);
  error = $state("");
  productionConfirmationOpen = $state(false);

  readonly form: ReturnType<typeof createMigrationForm>;
  readonly #fetch: typeof fetch;

  constructor(private readonly options: NewMigrationControllerOptions) {
    this.#fetch = options.fetch ?? fetch;
    this.form = createMigrationForm();
    if (this.assignedProjects) {
      this.stage = "configure";
    }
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
    const provider = this.assignedPath?.sourceProvider ?? this.sourceProvider;
    return provider ? getSourceProviderAdapter(provider) : null;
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
    return capabilityForSource(
      this.selectedTargetProfile,
      this.sourceProvider,
      this.defaultSourceApiUrl,
    );
  }

  get selectedTargetReady(): boolean {
    return targetReadyForSource(
      this.selectedTargetProfile,
      this.sourceProvider,
      this.defaultSourceApiUrl,
    );
  }

  private get selectedTargetIsGhes(): boolean {
    return isGhesTarget(this.selectedTargetProfile);
  }

  targetDisplayName(profile: TargetProfileView): string {
    return isGhesTarget(profile) ? "GitHub Enterprise Server" : profile.displayName;
  }

  targetReadiness(profile: TargetProfileView): string | null {
    return targetReadiness(this.sourceProvider, profile, this.defaultSourceApiUrl);
  }

  targetRouteReadiness(profile: TargetProfileView): string | null {
    return targetRouteReadiness(this.sourceProvider, profile, this.defaultSourceApiUrl);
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

  get assignedProjects() {
    return this.data.assignedProjects;
  }

  get assignedPath() {
    return this.assignedProjects?.find(
      (project) => project.assignment?.route === this.assignedRoute,
    )?.assignment;
  }

  get batchProjects() {
    if (this.assignedProjects) return this.assignedProjects;
    if (!this.sourceProvider || this.sourceApiUrl !== this.defaultSourceApiUrl) return [];
    return this.data.batchProjects?.[this.sourceProvider] ?? [];
  }

  get batchProjectsUnavailable(): boolean {
    return this.data.batchProjects === null;
  }

  get choosingProjects(): boolean {
    if (this.assignedProjects) return true;
    if (this.mode !== "batch" || this.batchProjectsUnavailable) return false;
    return this.batchInput
      ? this.batchInput === "projects"
      : this.batchProjects.some((project) => project.profiledAt);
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
    return this.choosingProjects ? this.pickedRepos : this.parsedRepositories.valid;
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

  get targetEnvApp(): boolean {
    return this.data.targetAuth?.mode === "github-app";
  }

  get targetEnvPat(): boolean {
    return !!this.data.targetAuth?.hasEnvPat;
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

  get sourceServerAuthed(): boolean {
    const provider = this.sourceProvider || "github";
    const source = this.configuredSources[provider];
    return source.authReady;
  }

  get targetServerAuthed(): boolean {
    return this.selectedTargetIsGhes
      ? this.selectedTargetReady
      : this.targetEnvApp || this.targetEnvPat;
  }

  get sourceReadyForSubmission(): boolean {
    return this.sourceServerAuthed;
  }

  get targetReadyForSubmission(): boolean {
    return this.targetServerAuthed;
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
      targetProfileExecutionReady:
        !!configuredTarget && this.targetRouteReadiness(configuredTarget) === null,
      hasSourceNamespaces: this.hasSourceOrgs,
      sourceNamespace: this.sourceOrg,
      sourceRepository: this.sourceRepo,
      sourceRepositoryName: this.sourceRepoName,
      repositoryInput: this.repoInput,
      choosingProjects: this.choosingProjects,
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
      targetOrganization: this.assignedPath?.targetOrg ?? this.targetOrg,
      targetRepository: this.derivedTargetRepo,
      repositories: this.validRepos,
      activeMigrations: this.activeMigrations,
      maxConcurrent: this.maxConcurrent,
    });
  }

  private setWorkflowPosition(position: MigrationWorkflowPosition): void {
    this.stage = position.stage;
    this.configurationStep = position.configurationStep;
  }

  validateStep(step: MigrationFormStep): MigrationFormIssue[] {
    return validateMigrationStep(step, this.validationState);
  }

  private assignedSelectionIssue(): string | undefined {
    if (!this.pickedRepos.length) return "Select at least one repository.";
    if (this.pickedRepos.length > MAX_PROFILE_PLAN_REPOS)
      return `Select up to ${MAX_PROFILE_PLAN_REPOS} repositories per batch.`;
    const names = this.pickedRepos.map((path) => path.split("/").at(-1)!.toLowerCase());
    if (new Set(names).size !== names.length)
      return "Choose repositories with distinct destination names. Names differing only by case share a destination name.";
    if (!this.assignedBody) return "Select repositories from the same assigned path.";
  }

  private get assignedBody() {
    const selected = new Set(this.pickedRepos);
    const projects = [];
    for (const project of this.assignedProjects ?? []) {
      const grant = project.assignment;
      if (!grant?.canMigrate || grant.route !== this.assignedRoute) continue;
      const repos = project.repositories
        .filter((repo) => selected.delete(repo.path))
        .map((repo) => repo.path.slice(project.namespace.length + 1));
      if (repos.length) projects.push({ grantId: grant.grantId, repos });
    }
    if (selected.size || !projects.length) return null;
    return {
      projects,
      groupRepositories: !!this.assignedPath?.groupedImports && this.groupRepositories,
      ...this.verificationOptions,
    };
  }

  private advanceAssigned(): boolean {
    const message = this.assignedSelectionIssue();
    this.issues = message ? [{ step: "repositories", field: "repositoryInput", message }] : [];
    if (message) {
      this.configurationStep = "repositories";
      return false;
    }
    if (this.configurationStep === "repositories") this.configurationStep = "destination";
    else this.stage = "review";
    return true;
  }

  goForward(): boolean {
    if (this.stage === "review") return false;
    if (this.assignedProjects) return this.advanceAssigned();
    const step: MigrationFormStep = this.stage === "route" ? "route" : this.configurationStep;
    this.issues = this.validateStep(step);
    if (this.issues.length > 0) return false;
    this.setWorkflowPosition(nextWorkflowPosition(this.workflowPosition));
    return true;
  }

  goBack(): boolean {
    if (this.stage === "route") return false;
    this.issues = [];
    if (this.assignedProjects) {
      if (this.stage === "review") this.stage = "configure";
      else this.configurationStep = "repositories";
      return true;
    }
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
    this.batchInput = undefined;
    this.pickedRepos = [];
    this.projectPicker = new ProjectPickerState();
    this.sourceProvider = provider;
    const compatibleTargets = this.compatibleTargetProfiles(provider);
    if (
      this.targetProfileId &&
      !compatibleTargets.some(
        (profile) =>
          profile.id === this.targetProfileId && this.targetRouteReadiness(profile) === null,
      )
    ) {
      this.targetProfileId = "";
      this.targetOrg = "";
    }
    this.sourceApiUrl = this.defaultSourceApiUrl;
    this.sourceOrg = this.sourceOrgs[0] ?? "";
    this.overrideSourceOrg = false;
    this.issues = [];
  }

  selectTargetProfile(profileId: string): void {
    this.targetProfileId = profileId;
    const profile = this.configuredTargetProfiles.find((candidate) => candidate.id === profileId);
    this.form.state.targetRepoVisibility = profile?.visibility.preselected;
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
    if (this.assignedProjects || this.submitting) return;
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

  private get canGroupBatch(): boolean {
    const provider = this.sourceProvider;
    const target = this.selectedTargetProfile;
    return (
      this.mode === "batch" &&
      !!provider &&
      !!target &&
      supportsGroupedImports(provider, target.platform, this.sourceApiUrl)
    );
  }

  get supportsVerificationHold(): boolean {
    if (!this.data.authEnabled || !this.data.currentUser) return false;
    if (this.assignedProjects) return !!this.assignedPath?.verificationHold;
    return (
      this.selectedTargetIsGhes &&
      !!this.sourceProvider &&
      !!getMigrationExecutor(
        this.sourceProvider,
        "ghes",
        this.sourceApiUrl || this.defaultSourceApiUrl,
      )
    );
  }

  private get verificationOptions() {
    return this.supportsVerificationHold && this.holdForVerification
      ? { holdForVerification: true }
      : {};
  }

  get batchPreviewRequest(): string | null {
    if (this.assignedProjects) {
      const body = this.assignedBody;
      return body ? JSON.stringify(body) : null;
    }
    if (
      this.mode === "single" &&
      this.sourceProvider &&
      this.selectedTargetIsGhes &&
      supportsGroupedImports(this.sourceProvider, "ghes", this.sourceApiUrl)
    ) {
      const { sourceRepo, ...body } = this.submissionPlan(this.sourceProvider).body;
      return JSON.stringify({ ...body, repos: [sourceRepo], groupRepositories: false });
    }
    const body = this.adminBatchBody;
    return body ? JSON.stringify(body) : null;
  }

  private get adminBatchBody() {
    return this.canGroupBatch && this.sourceProvider
      ? this.submissionPlan(this.sourceProvider).body
      : null;
  }

  private submissionPlan(sourceProvider: SourceProvider): SubmissionPlan {
    return buildSubmissionPlan({
      mode: this.mode,
      commonFields: {
        ...this.form.buildPayload(),
        ...this.verificationOptions,
        ...(this.canGroupBatch ? { groupRepositories: this.groupRepositories } : {}),
        sourceProvider,
        sourceApiUrl: this.sourceApiUrl || undefined,
        targetProfileId: this.targetProfileId,
      },
      sourceRepo: this.effectiveSourceRepo,
      targetOrg: this.targetOrg,
      targetRepo: this.derivedTargetRepo,
      repositories: this.validRepos,
    });
  }

  get supportsDryRun(): boolean {
    return this.assignedProjects ? !!this.assignedPath?.groupedImports : this.canGroupBatch;
  }

  checking = $state(false);

  async dryRun(): Promise<void> {
    if (this.stage !== "review" || !this.supportsDryRun || this.submitting) return;
    const body = this.assignedProjects ? this.assignedBody : this.adminBatchBody;
    if (!body) return;
    this.checking = true;
    try {
      await this.submitPlan({
        endpoint: "/api/migrate/batches/dry-run",
        body,
        destination: (id) => `/migrate/batches/${encodeURIComponent(id)}/dry-run`,
      });
    } finally {
      this.checking = false;
    }
  }

  async launchAssigned(previewed: string, reviewId?: string): Promise<void> {
    if (
      !this.assignedProjects ||
      this.stage !== "review" ||
      this.submitting ||
      previewed !== this.batchPreviewRequest
    )
      return;
    const body = this.assignedBody;
    if (body)
      await this.submitPlan({
        endpoint: "/api/migrate/batches",
        body: { ...body, reviewId },
        destination: (id) => `/migrate/batches/${id}`,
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
    await this.submitPlan(this.submissionPlan(sourceProvider));
  }

  private async submitPlan(plan: SubmissionPlan) {
    this.error = "";
    this.submitting = true;
    try {
      await this.launch(plan);
    } catch (error) {
      this.error = describeRequestFailure(error, "Migration request failed");
    } finally {
      this.submitting = false;
    }
  }

  /** Send the launch request and open the created migration or batch. */
  private async launch(plan: SubmissionPlan): Promise<void> {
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
    await this.options.navigate(plan.destination(id));
  }
}
