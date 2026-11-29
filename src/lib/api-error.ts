// Client-safe: reads the `{ error }` body the API routes return so a failed request
// can show the server's reason instead of a generic "Unknown error".
const MAX_REASON_LENGTH = 300;

function readReason(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  const reason = typeof body.error === "string" ? body.error.trim() : "";
  if (!reason) return null;
  return reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH - 1)}…` : reason;
}

/**
 * The reason in a failed API response, or `fallback` when it names none. The
 * fallback defaults to `HTTP <status>`; callers pass their own when the status
 * alone would not say which action failed.
 */
export async function readApiErrorReason(
  response: Response,
  fallback = `HTTP ${response.status}`,
): Promise<string> {
  try {
    return readReason(await response.json()) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * The message of an error thrown while sending a request, such as a network
 * failure, or `fallback` naming the action when the thrown value is not an Error.
 */
export function describeRequestFailure(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
