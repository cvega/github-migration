export type ApiQuery = Record<string, string | number | boolean | undefined>;

/** Join a validated API path and its defined query values onto the API root. */
export function buildApiUrl(apiRoot: string, path: string, query: ApiQuery, label: string): URL {
  assertSafeApiPath(path, label);
  const url = new URL(`${apiRoot}${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url;
}

/**
 * Reject an API path that could leave the configured API root: it must be
 * absolute, carry no query, fragment or backslash, and no segment may decode
 * (even through repeated percent-encoding) to a dot segment. `label` names the
 * API in the error, for example "GitLab API".
 */
export function assertSafeApiPath(path: string, label: string): void {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#")
  ) {
    throw new TypeError(`${label} path must be absolute and same-origin`);
  }
  for (const segment of path.split("/")) assertSafeSegment(segment, label);
}

function assertSafeSegment(segment: string, label: string): void {
  // Nested encoding can hide a dot segment. Each decoding pass must shorten the input or finish.
  let decoded = segment;
  for (let depth = 0; depth <= segment.length; depth += 1) {
    let decodedOnce: string;
    try {
      decodedOnce = decodeURIComponent(decoded);
    } catch {
      throw new TypeError(`${label} path contains invalid encoding`);
    }
    if (decodedOnce === "." || decodedOnce === "..") {
      throw new TypeError(`${label} path must not contain dot segments`);
    }
    if (decodedOnce === decoded) return;
    if (depth === segment.length) throw new TypeError(`${label} path contains excessive encoding`);
    decoded = decodedOnce;
  }
}
