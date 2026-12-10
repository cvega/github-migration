export const SOURCE_PERSON_STATES = ["active", "left", "unknown"] as const;
export type SourcePersonState = (typeof SOURCE_PERSON_STATES)[number];

// Providers repeat accounts across endpoints, often omitting the state field.
// Once both explicit states were seen, later sightings cannot resolve their order.
export function collectPersonStates() {
  const explicit = new Map<string, SourcePersonState>();
  return (identity: string, state: SourcePersonState): SourcePersonState => {
    const previous = explicit.get(identity);
    if (state === "unknown") return previous ?? "unknown";
    const merged = previous === undefined || previous === state ? state : "unknown";
    explicit.set(identity, merged);
    return merged;
  };
}
