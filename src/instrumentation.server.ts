import { dev } from "$app/env";
import { assertNoRenamedSettings } from "$lib/server/core/config/renamed";

if (!dev) assertNoRenamedSettings();
