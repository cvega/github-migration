import { KnownFailure } from "./known-failure";

/**
 * The message of a KnownFailure, which our own code wrote, else the caller's
 * fallback. Use where a response may name the cause but must never echo
 * anything else an exception carried.
 */
export function publicFailureMessage(error: unknown, fallback: string): string {
  return error instanceof KnownFailure ? error.message : fallback;
}

// Provider exceptions can carry credentials even in their name, message and cause.
// Only callers supply descriptive text, plus KnownFailure messages written by our code.
// Never stringify any other exception.
export function safeErrorReason(error: unknown, context?: string): string {
  if (error instanceof KnownFailure)
    return context ? `${context}: ${error.message}` : error.message;
  const name =
    [TypeError, RangeError, SyntaxError, Error].find((type) => error instanceof type)?.name ??
    "UnknownError";
  if (!context) return name;
  const status =
    error && typeof error === "object"
      ? Object.getOwnPropertyDescriptor(error, "status")?.value
      : undefined;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? `${context} (HTTP ${status})`
    : name === "UnknownError" || name === "Error"
      ? context
      : `${context} (${name})`;
}
