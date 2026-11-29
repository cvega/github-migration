export interface LinkRelation {
  target: string;
  /** Lower-cased relation tokens of one `rel` parameter. */
  relations: string[];
}

// Consume complete link values so quoted parameters and targets can contain commas.
const LINK_VALUE =
  /\s*<([^<>]+)>((?:\s*;\s*[\w-]+(?:\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^\s;,"]+))?)*)\s*(,|$)/y;
const LINK_PARAMETER = /;\s*([\w-]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;,"]+)))?/g;

/**
 * Parse an RFC 8288 `Link` header into one entry per `rel` parameter, or null
 * when any part of the header is malformed (including a dangling comma). An
 * empty header has no relations. Callers decide what the relations prove.
 */
export function parseLinkRelations(header: string): LinkRelation[] | null {
  const link = new RegExp(LINK_VALUE);
  const found: LinkRelation[] = [];
  while (link.lastIndex < header.length) {
    const entry = link.exec(header);
    if (!entry) return null;
    const [, target, parameters, separator] = entry;
    if (target === undefined || parameters === undefined) return null;
    for (const parameter of parameters.matchAll(LINK_PARAMETER)) {
      if (parameter[1]?.toLowerCase() !== "rel") continue;
      const tokens = (parameter[2] ?? parameter[3] ?? "").trim().toLowerCase().split(/\s+/);
      found.push({ target, relations: tokens });
    }
    if (separator === "," && link.lastIndex === header.length) return null;
  }
  return found;
}
