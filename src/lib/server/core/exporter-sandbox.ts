import { config } from "./config";

export interface ExporterSandboxPolicy {
  memory: string;
  cpus: number;
  pidsLimit: number;
}

const { exporter } = config;
const settings = {
  memory: exporter.memory,
  cpus: exporter.cpus,
  pidsLimit: exporter.pidsLimit,
};

/** One validation per sandbox setting, so callers can report each independently. */
export const exporterSandboxChecks: ReadonlyArray<() => unknown> = Object.values(settings);

export function getExporterSandboxPolicy(): ExporterSandboxPolicy {
  return {
    memory: settings.memory(),
    cpus: settings.cpus(),
    pidsLimit: settings.pidsLimit(),
  };
}
