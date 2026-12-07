export const VISIBILITIES = ["private", "internal", "public"] as const;
export type Visibility = (typeof VISIBILITIES)[number];
export const visibilityLabel = (value: Visibility) =>
  value.charAt(0).toUpperCase() + value.slice(1);

export interface VisibilityPolicy {
  allowed: Visibility[];
  preselected: Visibility;
}
