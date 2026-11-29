import { getSetupReadiness } from "$lib/server/application/setup";
import { hasMigrationHistory } from "$lib/server/migrate/database/migrations";
import { hasProfileHistory } from "$lib/server/profile/database/runs";

export function currentSetupReadiness() {
  return getSetupReadiness(hasProfileHistory() || hasMigrationHistory());
}
