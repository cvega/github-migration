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
type Verdict = Promise<void> | "independent" | { expires: number; status: number };
const verdicts = new Map<string, Verdict>();

function firstProbe<T>(
  key: string,
  send: (onLocalResponse: () => void) => Promise<T>,
  interrupted: Promise<never>,
) {
  // A repository-local response releases the batch while its own observation still fails.
  const local = Promise.withResolvers<void>();
  const operation = send(local.resolve);
  // A timed-out request can still be draining. Only the current probe owns this verdict.
  const pending = Promise.race([operation, local.promise, interrupted]).then(
    () => {
      if (verdicts.get(key) === pending) verdicts.set(key, "independent");
    },
    () => {
      if (verdicts.get(key) === pending) verdicts.delete(key);
    },
  );
  verdicts.set(key, pending);
  return operation;
}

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

function failureDetails(path: string, error: unknown) {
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
  if (!headers || !status || limited || !signals.has(path)) return { status, headers };
  if (applianceUnavailable(path, status, e.message))
    return { status, headers, scope: "appliance" } as const;
  if (status >= 400 && status < 500 && status !== 401 && status !== 429)
    return { status, headers, scope: "local" } as const;
  return { status, headers };
}

export function profileProbes(baseUrl: string, appliance: boolean, now = Date.now) {
  const { host, origin } = new URL(baseUrl);
  const summary = new Map<string, { status: number; skipped: number }>();

  async function attempt<T>(
    path: string,
    send: () => Promise<T>,
    key?: string,
    onLocalResponse?: () => void,
  ) {
    try {
      return await send();
    } catch (error) {
      const { status, headers, scope } = failureDetails(path, error);
      if (key && scope === "appliance") {
        verdicts.set(key, { status, expires: now() + 3_600_000 });
        if (!summary.has(path)) summary.set(path, { status, skipped: 0 });
      }
      if (scope === "local") onLocalResponse?.();
      if (scope === "appliance" || (scope === "local" && status === 404))
        throw new Error("Optional GitHub probe unavailable");
      console.warn(
        `[profile] request failed on ${host} (${headers && typeof status === "number" ? status : "network"})`,
      );
      throw error;
    }
  }

  return {
    async request<T>(path: string, send: () => Promise<T>, interrupted: Promise<never>) {
      if (!appliance || !signals.has(path)) return attempt(path, send);
      const key = origin + path;
      let cached = verdicts.get(key);
      while (cached instanceof Promise) {
        await Promise.race([cached, interrupted]);
        cached = verdicts.get(key);
      }
      if (cached === "independent") return attempt(path, send, key);
      if (cached && cached.expires > now()) {
        const entry = summary.get(path) ?? { status: cached.status, skipped: 0 };
        entry.skipped++;
        summary.set(path, entry);
        throw new Error("Optional GitHub probe unavailable");
      }
      return firstProbe(key, (release) => attempt(path, send, key, release), interrupted);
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
