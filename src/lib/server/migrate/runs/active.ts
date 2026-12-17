import type { CreateMigrationRequest } from "$lib/migrate/types";
import { MigrationRetired } from "./retirement";

export interface RunRegistration {
  signal: AbortSignal;
  token: symbol;
}

export type Claims = readonly ({ id: string } & RunRegistration)[];

export interface PrepareRetryPolicy {
  ownsClaim(): boolean;
  authorized(): boolean;
}

export class ActiveMigrationRuns {
  readonly #controllers = new Map<string, AbortController>();
  readonly #runTokens = new Map<string, symbol>();
  readonly #activePromises = new Map<string, Promise<void>>();
  readonly #queuedRequests = new Map<string, CreateMigrationRequest>();
  readonly #retiredTokens = new Set<symbol>();
  #retirement = new AbortController();

  // An operator may already have aborted the run signal when shutdown begins.
  get retirementSignal(): AbortSignal {
    return this.#retirement.signal;
  }

  /** True once admission is fenced for shutdown or reload. */
  get retiring(): boolean {
    return this.retirementSignal.aborted;
  }

  /** True when this run was aborted by retirement, not by an operator. */
  isRetired(id: string, token: symbol): boolean {
    return this.owns(id, token) && this.#retiredTokens.has(token);
  }

  /**
   * Fence admission, abort every live run with a retirement reason, and wait
   * for each to settle. Resolves false if a run is still active at the
   * deadline; the caller must then not hand the data directory over.
   */
  async retire(timeoutMs: number): Promise<boolean> {
    this.#retirement.abort();
    for (const [id, controller] of this.#controllers) {
      const token = this.#runTokens.get(id);
      if (!token || controller.signal.aborted) continue;
      this.#retiredTokens.add(token);
      controller.abort(new MigrationRetired());
    }
    const pending = [...this.#activePromises.values()];
    if (pending.length === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      const settled = await Promise.race([Promise.allSettled(pending).then(() => true), deadline]);
      return settled && this.#activePromises.size === 0;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Reopen admission for a successor instance that shares this module. */
  reopen(): void {
    if (this.retiring) this.#retirement = new AbortController();
  }

  activeIds(): IterableIterator<string> {
    return this.#activePromises.keys();
  }

  isActive(id: string): boolean {
    return this.#activePromises.has(id);
  }

  hasClaim(id: string): boolean {
    return this.#runTokens.has(id);
  }

  claim(id: string, abortImmediately = false): RunRegistration | null {
    if (this.retiring || this.hasClaim(id)) return null;
    const controller = new AbortController();
    if (abortImmediately) controller.abort();
    const token = Symbol(id);
    this.#controllers.set(id, controller);
    this.#runTokens.set(id, token);
    return { signal: controller.signal, token };
  }

  attach(id: string, token: symbol, promise: Promise<void>): boolean {
    if (!this.owns(id, token)) return false;
    this.#activePromises.set(id, promise);
    return true;
  }

  signalFor(id: string, token: symbol) {
    return this.owns(id, token) ? this.#controllers.get(id)?.signal : undefined;
  }

  owns(id: string, token: symbol): boolean {
    return this.#runTokens.get(id) === token;
  }

  finish(id: string, token: symbol): boolean {
    if (!this.owns(id, token)) return false;
    this.#controllers.delete(id);
    this.#runTokens.delete(id);
    this.#retiredTokens.delete(token);
    this.#activePromises.delete(id);
    return true;
  }

  abort(id: string): boolean {
    const controller = this.#controllers.get(id);
    if (!controller || controller.signal.aborted) return false;
    controller.abort();
    return true;
  }

  enqueue(id: string, request: CreateMigrationRequest): void {
    this.#queuedRequests.set(id, request);
  }

  takeQueued(id: string): CreateMigrationRequest | undefined {
    const request = this.#queuedRequests.get(id);
    this.#queuedRequests.delete(id);
    return request;
  }

  dropQueued(id: string): boolean {
    return this.#queuedRequests.delete(id);
  }
}

export const activeMigrationRuns = new ActiveMigrationRuns();
