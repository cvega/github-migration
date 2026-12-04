const repo = "/repos/{owner}/{repo}/";
const org = "/orgs/{org}/";
const signals = new Map([
  [`${repo}code-scanning/alerts`, "code scanning"],
  [`${repo}tags/protection`, "tag protection"],
  [`${org}codespaces/secrets`, "Codespaces secrets"],
  [`${org}installations`, "app installations"],
  [`${org}properties/schema`, "custom properties"],
  [`${org}dependabot/secrets`, "Dependabot secrets"],
  [`${org}actions/secrets`, "Actions secrets"],
  [`${org}actions/variables`, "Actions variables"],
  [`${org}actions/runners`, "Actions runners"],
  [`${org}teams`, "teams"],
  [`${org}rulesets`, "rulesets"],
  [`${repo}hooks`, "webhooks"],
  [`${repo}collaborators`, "collaborators"],
]);
const unavailable = new Map<string, { expires: number; status: number }>();
const pending = new Map<string, Promise<void>>();

function applianceUnavailable(path: string, status: number, message: string) {
  if (status >= 500) return true;
  if (path.endsWith("/code-scanning/alerts"))
    return (
      status === 403 &&
      /advanced security (?:is |must be |has been )?(?:not enabled|disabled|enabled for this repository to use code scanning)/i.test(
        message,
      )
    );
  return (
    status === 404 &&
    [
      `${repo}tags/protection`,
      `${org}codespaces/secrets`,
      `${org}installations`,
      `${org}properties/schema`,
    ].includes(path)
  );
}

function failureDetails(error: unknown) {
  const e = error as Error & {
    status?: number;
    response?: { headers: Record<string, string> };
  };
  const status = e.status;
  const headers = e.response?.headers;
  const limited =
    status === 403 &&
    (headers?.["x-ratelimit-remaining"] === "0" ||
      headers?.["retry-after"] ||
      /rate limit/i.test(e.message));
  return { status, headers, limited, message: e.message };
}

export function profileProbes(baseUrl: string, appliance: boolean, now = Date.now) {
  const { host, origin } = new URL(baseUrl);
  const summary = new Map<string, { status: number; skipped: number }>();

  async function attempt<T>(path: string, send: () => Promise<T>, key?: string) {
    try {
      return await send();
    } catch (error) {
      const { status, headers, limited, message } = failureDetails(error);
      if (status && headers && !limited && signals.has(path)) {
        const expected = applianceUnavailable(path, status, message);
        if (key && expected) {
          unavailable.set(key, { status, expires: now() + 3_600_000 });
          if (!summary.has(path)) summary.set(path, { status, skipped: 0 });
        }
        if (expected || status === 404) throw new Error("Optional GitHub probe unavailable");
      }
      console.warn(
        `[profile] request failed on ${host} (${headers && typeof status === "number" ? status : "network"})`,
      );
      throw error;
    }
  }

  return {
    async request<T>(path: string, send: () => Promise<T>) {
      if (!appliance || !signals.has(path)) return attempt(path, send);
      const key = origin + path;
      // Concurrent repositories must observe the previous probe's verdict before dispatch.
      while (pending.has(key)) await pending.get(key);
      const cached = unavailable.get(key);
      if (cached && cached.expires > now()) {
        const entry = summary.get(path) ?? { status: cached.status, skipped: 0 };
        entry.skipped++;
        summary.set(path, entry);
        throw new Error("Optional GitHub probe unavailable");
      }
      unavailable.delete(key);
      const operation = attempt(path, send, key);
      const release = () => {
        pending.delete(key);
      };
      pending.set(key, operation.then(release, release));
      return operation;
    },
    report() {
      for (const [path, { status, skipped }] of summary) {
        const unit = path.startsWith(repo) ? "repositories" : "organizations";
        console.info(
          `[profile] ${signals.get(path)} unavailable on ${host} (${status}); skipped for ${skipped} ${unit} in this run`,
        );
      }
      summary.clear();
    },
  };
}
