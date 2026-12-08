import { createHash } from "node:crypto";

// Pin the owner's disposable endpoint pair without publishing its tenant name.
export function approvedTarget() {
  const {
    GHES_TARGET_URL: base,
    GHES_TARGET_SSH_HOST: host,
    GHES_TARGET_SSH_PORT: port,
  } = process.env;
  const pair = createHash("sha256").update([base, host, port].join("\n")).digest("hex");
  if (!base || pair !== "c0f2f0417735966b7292343e456f9e58b7601e80fffa2a8bea4aa74f37804b15")
    throw Error("Target mismatch");
  return base;
}
