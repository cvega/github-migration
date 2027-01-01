export interface SamlConfiguration {
  origin: string;
  revision: string;
  issuer: string;
  redirectUrl: string;
  subject: { nameIdFormat: string } | { attribute: string };
  certificates: { pem: string; fingerprint: string; expiresAt: string; verifiedSigner: boolean }[];
  linksVersion: number;
  testedAt: string | null;
}

export interface SamlSetupData {
  setupToken: string;
  serviceProvider: { origin: string; entityId: string; acsUrl: string } | null;
  active: SamlConfiguration | null;
  disabled: SamlConfiguration | null;
  draft: SamlConfiguration | null;
  relinksRequired: number;
  testAccounts: { username: string; displayName: string | null }[];
  account: {
    username: string;
    active: boolean;
    recovery: boolean;
    federated: boolean;
    activeSubject: string | null;
    draftSubject: string | null;
  } | null;
}

export interface SamlAttempt {
  id: string;
  status: "pending" | "passed" | "failed" | "expired" | "superseded";
  username: string;
  revision: string;
  linksVersion: number;
  signerFingerprint: string | null;
  finishedAt: string | null;
}

export class SamlRequestError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly fields: string[] = [],
  ) {
    super(message);
  }
}

export async function samlRequest<T>(query = "", payload?: object): Promise<T> {
  const response = await fetch(
    `/api/admin/saml${query}`,
    payload
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      : undefined,
  );
  const value = await response.json().catch(() => null);
  if (!response.ok || !value) {
    throw new SamlRequestError(
      value?.error ?? "SAML request could not be completed.",
      value?.code,
      value?.fields,
    );
  }
  return value;
}

export function samlError(cause: unknown): string {
  if (!(cause instanceof SamlRequestError))
    return "SAML request could not be completed. Try again.";
  if (cause.code === "stale_revision" || cause.code === "stale_link")
    return "The saved configuration changed. Reload before trying again.";
  if (cause.code === "duplicate_subject")
    return "That SAML subject is already linked to another account.";
  return cause.message;
}
