export const SOURCE_PERSON_STATES = ["active", "left", "unknown"] as const;
export type SourcePersonState = (typeof SOURCE_PERSON_STATES)[number];
