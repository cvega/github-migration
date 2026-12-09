import { z } from "zod";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";

export class ImportedIdentityUnconfirmed extends Error {
  constructor(guid: string, identity: string, detail: string) {
    super(`GHES import ${guid} stays locked. An administrator must check ${identity}: ${detail}.`);
  }
}

const account = z.object({
  login: z.string(),
  id: z.number().int().positive(),
  created_at: z.iso.datetime({ offset: true }),
  suspended_at: z.iso.datetime({ offset: true }).nullish(),
});

export type AccountFetch = (url: string, init: RequestInit) => Promise<Response>;

export async function suspendCreatedAccount(
  config: GhesTargetConnectionConfig,
  guid: string,
  login: string,
  started: number,
  record: (message: string) => void,
  signal?: AbortSignal,
  send: AccountFetch = fetch,
) {
  const url = `${config.profile.apiUrl.replace(/\/$/, "")}/users/${encodeURIComponent(login)}`;
  const options = {
    headers: {
      Authorization: `Bearer ${config.siteAdminToken}`,
      Accept: "application/vnd.github+json",
    },
    redirect: "error" as const,
    signal,
  };
  const fail = (detail: string) => new ImportedIdentityUnconfirmed(guid, login, detail);
  async function read(expected: string) {
    try {
      const response = await send(url, { ...options, method: "GET" });
      if (!response.ok) throw new Error();
      const user = account.parse(await response.json());
      if (user.login !== login) throw new Error();
      return user;
    } catch {
      throw fail(`${expected}, account readback unconfirmed`);
    }
  }
  const before = await read("expected the newly created login");
  const evidence = `ID ${before.id}, created ${before.created_at}`;
  record(`GHES import ${guid} reported ${login} with ${evidence}`);
  if (!(Date.parse(before.created_at) > started))
    throw fail(`${evidence} is not later than import start ${new Date(started).toISOString()}`);
  // Creation time cannot distinguish reassignment to another newly created account.
  // GHES suspends by login. Reassignment between GET and PUT can affect another
  // account; the second GET detects a changed ID but cannot undo that write.
  if (!before.suspended_at) {
    try {
      const response = await send(`${url}/suspended`, { ...options, method: "PUT" });
      if (response.status !== 204) throw new Error();
    } catch {
      throw fail(`suspension of expected ID ${before.id} is unconfirmed`);
    }
  }
  const after = await read(`expected suspended ID ${before.id}`);
  if (after.id !== before.id || !after.suspended_at)
    throw fail(
      `expected suspended ID ${before.id}, found ID ${after.id} with suspension ${after.suspended_at ?? "unconfirmed"}`,
    );
}
