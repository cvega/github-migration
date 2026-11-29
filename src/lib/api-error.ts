// Client-safe: reads the `{ error }` body the API routes return so a failed request
// can show the server's reason instead of a generic "Unknown error".
const MAX_REASON_LENGTH = 300;

function readReason(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  const reason = typeof body.error === "string" ? body.error.trim() : "";
  if (!reason) return null;
  return reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH - 1)}…` : reason;
}

/** The reason in a failed API response, or `HTTP <status>` when it names none. */
export async function readApiErrorReason(response: Response): Promise<string> {
  try {
    return readReason(await response.json()) ?? `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}
