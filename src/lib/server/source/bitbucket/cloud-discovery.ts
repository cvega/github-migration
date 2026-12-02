import { BITBUCKET_CLOUD_WORKSPACE_SLUG } from "$lib/source/editions";

interface CloudDiscoveryConnection {
  workspace: string;
  email: string;
  apiToken: string;
  /** Operator-supplied expiration in Unix milliseconds. */
  expiresAt: number;
}

const API_ORIGIN = "https://api.bitbucket.org";

/** Request preparation for a single workspace inventory traversal. */
export class BitbucketCloudDiscovery {
  readonly #workspace: string;
  readonly #authorization: string;
  readonly #expiresAt: number;
  readonly #visited = new Set<string>();

  constructor({ workspace, email, apiToken, expiresAt }: CloudDiscoveryConnection) {
    if (
      (workspace !== "" && !BITBUCKET_CLOUD_WORKSPACE_SLUG.test(workspace)) ||
      !/^[^:\s@]+@[^:\s@]+$/.test(email) ||
      !apiToken.trim() ||
      !Number.isFinite(expiresAt)
    ) {
      throw new TypeError("Invalid Bitbucket Cloud discovery configuration");
    }
    this.#workspace = workspace;
    this.#expiresAt = expiresAt;
    this.#authorization = `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;
  }

  headers(workspace: string, now = Date.now()): Headers {
    if (
      (this.#workspace && workspace !== this.#workspace) ||
      !BITBUCKET_CLOUD_WORKSPACE_SLUG.test(workspace)
    )
      throw new Error("Bitbucket Cloud workspace is out of scope");
    return this.#authHeaders(now);
  }

  workspaceListRequest(page: number, limit: number): Request {
    return new Request(`${API_ORIGIN}/2.0/user/workspaces?page=${page}&pagelen=${limit}`, {
      headers: this.#authHeaders(Date.now()),
      redirect: "error",
    });
  }

  #authHeaders(now: number): Headers {
    this.checkExpiry(now);
    return new Headers({ Authorization: this.#authorization });
  }

  checkExpiry(now = Date.now()): void {
    if (!Number.isFinite(now) || now >= this.#expiresAt) {
      throw new Error("Bitbucket Cloud API token expired. Rotate the token before discovery.");
    }
  }

  request(workspace: string, next?: string, now = Date.now()): Request {
    const headers = this.headers(workspace, now);
    const path = `/2.0/repositories/${workspace}`;
    const url = URL.parse(next ?? API_ORIGIN + path);
    if (
      !url ||
      url.origin !== API_ORIGIN ||
      url.protocol !== "https:" ||
      url.pathname !== path ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw new Error("Invalid Bitbucket Cloud pagination link");
    }
    if (this.#visited.has(url.href)) throw new Error("Bitbucket Cloud pagination link repeated");
    if (this.#visited.size >= 1_000) throw new Error("Bitbucket Cloud page limit reached");
    this.#visited.add(url.href);
    return new Request(url, {
      redirect: "error",
      headers,
    });
  }
}
