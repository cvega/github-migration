function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Safely parse a JSON request body. Returns the parsed object or an error string.
 */
export async function parseJsonBody(
  request: Request,
): Promise<{ data: Record<string, unknown> } | { error: string; status: 400 | 415 }> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return { error: "Content-Type must be application/json", status: 415 };
  }
  try {
    const data = await request.json();
    if (!isJsonObject(data)) return { error: "Request body must be a JSON object", status: 400 };
    // The parsed object itself is returned, not a copy, so its own keys are kept exactly.
    return { data };
  } catch {
    return { error: "Invalid JSON in request body", status: 400 };
  }
}
