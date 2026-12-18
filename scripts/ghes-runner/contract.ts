import { z } from "zod";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";

const guid = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/);
const archive = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*\.tar\.gz$/);
const operation = z.discriminatedUnion("command", [
  z.strictObject({ command: z.literal("prepare"), archive }),
  z.strictObject({ command: z.literal("map"), guid, csv: z.string().min(1) }),
  z.strictObject({ command: z.literal("import"), archive, guid }),
  z.strictObject({ command: z.literal("audit"), guid }),
  z.strictObject({ command: z.literal("unlock"), guid }),
]);
export type Operation = z.infer<typeof operation>;

export const binding = z.strictObject({
  pairId: z.uuid(),
  id: z.uuid(),
  ordinal: z.int().positive(),
  claimNonce: z.uuid(),
  appliance: z.hash("sha256"),
  command: z.enum(["prepare", "map", "import", "audit", "unlock"]),
  inputHash: z.hash("sha256"),
});
export type Binding = z.infer<typeof binding>;

export const requestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("submit"), binding, operation }),
  z.strictObject({ action: z.literal("status"), binding }),
  z.strictObject({ action: z.literal("fence"), binding }),
]);

function digest(value: unknown) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

export function applianceIdentity(target: GhesTargetConnectionConfig) {
  return digest([
    target.profile.id,
    target.profile.apiUrl,
    target.profile.webUrl,
    target.sshHost.toLowerCase(),
    target.sshPort,
    target.sshHostFingerprint,
    target.sshUsername,
    target.siteAdminUsername,
    target.remoteDirectory,
  ]);
}

// Persist this binding before the first submission. Neither status nor fencing needs the CSV.
export function bindOperation(
  target: GhesTargetConnectionConfig,
  pairId: string,
  ordinal: number,
  input: Operation,
): Binding {
  return binding.parse({
    pairId,
    id: crypto.randomUUID(),
    ordinal,
    claimNonce: crypto.randomUUID(),
    appliance: applianceIdentity(target),
    command: input.command,
    inputHash: digest(operation.parse(input)),
  });
}

export function commandAttempt(
  target: GhesTargetConnectionConfig,
  pairId: string,
  request: z.infer<typeof requestSchema>,
) {
  const b = request.binding;
  if (pairId !== b.pairId || b.appliance !== applianceIdentity(target))
    throw new Error("Wrong runner");
  if (
    request.action === "submit" &&
    (request.operation.command !== b.command || digest(request.operation) !== b.inputHash)
  )
    throw new Error("Wrong command");
  // Use the canonical origin for serialization even across changes to SSH settings.
  return {
    id: b.id,
    appliance: new URL(target.profile.webUrl).origin,
    command: b.command,
    fingerprint: digest(b),
  };
}
