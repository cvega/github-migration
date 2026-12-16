import type { NumericObservation } from "$lib/source/types";

type Unavailable = Extract<NumericObservation, { kind: "unavailable" }>;

export class CollectionEvidence {
  #failure?: Unavailable;
  #incomplete = false;

  constructor(private readonly unavailable: (error: unknown) => Unavailable) {}

  get failure() {
    return this.#failure;
  }

  markIncomplete(): void {
    this.#incomplete = true;
  }

  recordUnavailable(failure: Unavailable): void {
    this.#failure ??= failure;
  }

  async inspect<T>(
    signal: AbortSignal | undefined,
    read: () => Promise<T>,
  ): Promise<T | undefined> {
    signal?.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      signal?.throwIfAborted();
      this.recordUnavailable(this.unavailable(error));
    }
  }

  async visitPages(
    pages: AsyncIterable<unknown[]>,
    signal: AbortSignal | undefined,
    visit: (row: unknown) => void | Promise<void>,
  ): Promise<void> {
    await this.inspect(signal, async () => {
      for await (const page of pages) {
        for (const row of page) {
          await this.inspect(signal, async () => visit(row));
        }
      }
    });
  }

  observation<T>(entries: ReadonlyMap<string, T>) {
    if (this.#failure && entries.size === 0) return this.#failure;
    const kind = this.#failure || this.#incomplete ? ("at-least" as const) : ("exact" as const);
    return { kind, records: [...entries.values()] };
  }
}
