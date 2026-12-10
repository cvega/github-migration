import type { SourcePersonState } from "$lib/source/person-state";
import type { NumericObservation } from "$lib/source/types";

export interface Identity {
  sourceIdentity: string;
  displayName: string;
  sourceState?: SourcePersonState;
  login?: string;
  email?: string;
  accountId?: string;
  nickname?: string;
}
type Missing = Extract<NumericObservation, { kind: "unavailable" }>;
export type Identities = Missing | { kind: "exact" | "at-least"; records: Identity[] };

export function mergeIdentities(...parts: Identities[]): Identities {
  const distinct = new Map<string, Identity>();
  for (const part of parts)
    if (part.kind !== "unavailable")
      for (const row of part.records) distinct.set(row.sourceIdentity, row);
  const failure = parts.find((part) => part.kind === "unavailable");
  if (!distinct.size && failure) return failure;
  return {
    kind: parts.every((part) => part.kind === "exact") ? "exact" : "at-least",
    records: [...distinct.values()],
  };
}

export interface IdentityPage {
  values: unknown[];
  next?: () => Promise<IdentityPage>;
}

function unavailableReason(error: unknown): Missing["reason"] {
  const status = error instanceof Error && "status" in error ? error.status : undefined;
  return status === 403 || status === 401 ? "forbidden" : "not-reported";
}

/** Stop each evidence source after 100 entries or ten pages, retaining partial observations. */
export async function identityPages(
  first: () => Promise<IdentityPage>,
  parse: (row: unknown) => Identity[],
  signal?: AbortSignal,
  requestBudget?: { remaining: number },
): Promise<Identities> {
  const records: Identity[] = [];
  let read = 0;
  let next: (() => Promise<IdentityPage>) | undefined = first;
  let missing: Missing["reason"] | undefined;
  try {
    for (let pages = 0; next && pages < 10 && read < 100; pages++) {
      signal?.throwIfAborted();
      if (requestBudget) {
        if (requestBudget.remaining === 0) {
          missing = "request-budget";
          break;
        }
        requestBudget.remaining--;
      }
      const page: IdentityPage = await next();
      for (const row of page.values.slice(0, 100 - read)) {
        try {
          records.push(...parse(row));
        } catch {
          missing = "not-reported";
        }
      }
      read += page.values.length;
      next = page.next;
    }
  } catch (error) {
    signal?.throwIfAborted();
    missing = unavailableReason(error);
  }
  if (missing && !records.length) return { kind: "unavailable", reason: missing };
  return { kind: next || missing || read > 100 ? "at-least" : "exact", records };
}
