import { afterEach, describe, expect, test } from "bun:test";
import { getExporterSandboxPolicy } from "./exporter-sandbox";

const KEYS = ["EXPORTER_MEMORY", "EXPORTER_CPUS", "EXPORTER_PIDS_LIMIT"] as const;

afterEach(() => {
  for (const key of KEYS) delete process.env[key];
});

describe("exporter sandbox policy", () => {
  test("uses bounded defaults", () => {
    expect(getExporterSandboxPolicy()).toEqual({
      memory: "2g",
      cpus: 2,
      pidsLimit: 256,
    });
  });

  test("accepts explicit bounded settings", () => {
    process.env.EXPORTER_MEMORY = "4096MiB";
    process.env.EXPORTER_CPUS = "1.5";
    process.env.EXPORTER_PIDS_LIMIT = "512";

    expect(getExporterSandboxPolicy()).toEqual({
      memory: "4096mib",
      cpus: 1.5,
      pidsLimit: 512,
    });
  });

  test("rejects unbounded resource values", () => {
    for (const [key, value] of [
      ["EXPORTER_MEMORY", "unbounded"],
      ["EXPORTER_CPUS", "0"],
      ["EXPORTER_PIDS_LIMIT", "8"],
    ] as const) {
      process.env[key] = value;
      expect(() => getExporterSandboxPolicy()).toThrow(key);
      delete process.env[key];
    }
  });
});
