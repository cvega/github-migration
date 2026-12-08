import { Client } from "ssh2";
import { config } from "../../../src/lib/server/core/config";
import { verifySshHostKey } from "../../../src/lib/server/core/ssh-host-key";

import { approvedTarget } from "./target";

const cfg = config.targets.ghes;
approvedTarget();
const guid = process.argv[2];
if (guid && !/^[0-9a-f-]{36}$/.test(guid)) throw Error("Invalid GUID");
const upload = process.argv[3];
if (upload && !/^\/home\/admin\/[0-9a-f-]{36}\.tar\.gz$/.test(upload))
  throw Error("Unexpected upload path");
const measure = [
  guid &&
    `sudo -n find /data/user/tmp /data/user/migrations /data/user/enterprise-migrations -maxdepth 5 -iname "*${guid}*" -prune -exec du -sk -- {} + 2>/dev/null | cut -f1`,
  upload && `du -k -- ${upload} | cut -f1`,
]
  .filter(Boolean)
  .join("; ");
const client = new Client();
client
  .once("ready", () =>
    client.exec(
      `df -Pk /home/admin /data/user; sudo -n du -sk /data/user/tmp /data/github/current/tmp 2>/dev/null; ps -eo comm,etime | grep -E 'ghe-migrator|ghe-migration' | head -10; ${measure}`,
      (err, stream) => {
        if (err) {
          client.end();
          throw err;
        }
        stream.on("data", (b: Buffer) => process.stdout.write(b));
        stream.on("close", () => client.end());
      },
    ),
  )
  .connect({
    host: cfg.sshHost(),
    port: cfg.sshPort(),
    username: cfg.sshUsername(),
    privateKey: cfg.sshPrivateKey(),
    hostVerifier: (key: Buffer) => verifySshHostKey(key, cfg.sshHostFingerprint()),
  });
