export type { AuthUser, UserRole } from "$lib/auth-user";

import type { AuthUser, UserRole } from "$lib/auth-user";

/** Roles the app_users CHECK constraint admits. */
export const USER_ROLES = ["admin", "operator"] as const satisfies readonly UserRole[];

export interface AuthPrincipal {
  user: AuthUser;
  sessionTokenHash: string;
}

export interface StoredUser extends AuthUser {
  passwordHash: string | null;
}
