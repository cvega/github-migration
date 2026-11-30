/**
 * The review stage's check of names that already exist on a GHES target: it
 * runs the preflight for the listed repositories, applies an administrator's
 * group approvals and single decisions, and says which repositories may
 * launch. The server decides and records everything; this only mirrors it.
 */
import { describeRequestFailure, readApiErrorReason } from "$lib/api-error";
import type { GhesDecision } from "$lib/migrate/ghes-decisions";
import {
  type EvidenceGroup,
  type IdentityPreflight,
  type PreflightDecision,
  type PreflightIdentity,
  type PreflightReadiness,
  preflightReadiness,
} from "$lib/migrate/ghes-evidence";

export interface NameCheckRequest {
  sourceProvider: string;
  sourceApiUrl?: string;
  targetProfileId: string;
  targetOrg: string;
  repos: string[];
}

export type NameCheck =
  /** Not a GHES destination: names there are mannequins, reattributed after import. */
  | { status: "none" }
  | { status: "checking" }
  | { status: "failed"; reason: string }
  | { status: "checked"; preflight: IdentityPreflight };

interface DecidedIdentity {
  ref: string;
  decision: PreflightDecision;
}

const API = "/api/migrate/identity-preflight";

/** The preflight with each listed name's decision replaced by the server's saved one. */
function withDecisions(preflight: IdentityPreflight, decided: DecidedIdentity[]) {
  const saved = new Map(decided.map(({ ref, decision }) => [ref, decision]));
  return {
    ...preflight,
    groups: preflight.groups.map((group) => ({
      ...group,
      identities: group.identities.map((identity) => ({
        ...identity,
        decision: saved.get(identity.ref) ?? identity.decision,
      })),
    })),
  };
}

export class NameConflicts {
  check = $state<NameCheck>({ status: "none" });
  /** True while an approval or decision is being saved. */
  saving = $state(false);
  error = $state("");
  #request: NameCheckRequest | null = null;
  /** Counts checks, so an answer for an earlier repository list is dropped. */
  #sequence = 0;

  constructor(private readonly send: typeof fetch) {}

  get preflight(): IdentityPreflight | null {
    return this.check.status === "checked" ? this.check.preflight : null;
  }

  /** How many names already exist on the target, decided or not. */
  get count(): number {
    return this.preflight?.groups.reduce((sum, group) => sum + group.identities.length, 0) ?? 0;
  }

  get readiness(): PreflightReadiness | null {
    return this.preflight ? preflightReadiness(this.preflight) : null;
  }

  clear(): void {
    this.#sequence += 1;
    this.#request = null;
    this.check = { status: "none" };
    this.error = "";
  }

  /** Checks the names these repositories bring; a failure is shown, never treated as no names. */
  async run(request: NameCheckRequest): Promise<void> {
    const sequence = ++this.#sequence;
    this.#request = request;
    this.check = { status: "checking" };
    this.error = "";
    const result = await this.#post<IdentityPreflight>(API, request);
    if (sequence !== this.#sequence) return;
    this.check =
      "error" in result
        ? { status: "failed", reason: result.error }
        : { status: "checked", preflight: result.data };
  }

  async again(): Promise<void> {
    if (this.#request) await this.run(this.#request);
  }

  /** Keeps only the repositories still waiting, after the ready ones launched. */
  keep(repositories: string[]): void {
    const preflight = this.preflight;
    if (!preflight) return;
    const repos = preflight.repositories.filter(({ source }) => repositories.includes(source));
    this.check = { status: "checked", preflight: { ...preflight, repositories: repos } };
    if (this.#request) this.#request = { ...this.#request, repos: repositories };
  }

  async approve(group: EvidenceGroup): Promise<void> {
    const preflight = this.preflight;
    if (!preflight) return;
    // The server refuses a same-directory approval once the statement this check saw has changed.
    const saved = await this.#save<{ approvedBy: string; decided: DecidedIdentity[] }>(
      `${API}/approvals`,
      {
        targetProfileId: preflight.targetProfileId,
        targetOrg: preflight.organization,
        group,
        sameDirectoryRevision: preflight.sameDirectory.revision,
      },
    );
    if (!saved || !this.preflight) return;
    const next = withDecisions(this.preflight, saved.decided);
    next.groups = next.groups.map((entry) =>
      entry.group === group ? { ...entry, approvedBy: saved.approvedBy } : entry,
    );
    this.check = { status: "checked", preflight: next };
  }

  /** Saves one name's decision, or overrides the saved one the row showed. */
  async decide(
    identity: PreflightIdentity,
    decision: GhesDecision,
    targetLogin: string,
  ): Promise<boolean> {
    const preflight = this.preflight;
    if (!preflight) return false;
    const previous = identity.decision;
    const saved = await this.#save<DecidedIdentity>(`${API}/decisions`, {
      targetProfileId: preflight.targetProfileId,
      targetOrg: preflight.organization,
      sourceKind: identity.sourceKind,
      sourceRef: identity.ref,
      decision,
      targetLogin,
      ...(previous ? { previous: { login: previous.target, decision: previous.decision } } : {}),
    });
    if (!saved || !this.preflight) return false;
    this.check = { status: "checked", preflight: withDecisions(this.preflight, [saved]) };
    return true;
  }

  async #save<T>(path: string, body: unknown): Promise<T | null> {
    this.saving = true;
    this.error = "";
    try {
      const result = await this.#post<T>(path, body);
      if ("error" in result) this.error = result.error;
      return "error" in result ? null : result.data;
    } finally {
      this.saving = false;
    }
  }

  async #post<T>(path: string, body: unknown): Promise<{ data: T } | { error: string }> {
    try {
      const response = await this.send(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) return { error: await readApiErrorReason(response) };
      return { data: (await response.json()) as T };
    } catch (error) {
      return { error: describeRequestFailure(error, "The request failed") };
    }
  }
}
