import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { ConfigIssueError, readPositiveIntegerSetting } from "../config-issue";
import { MAX_TIMER_DELAY_MS } from "../http/options";
import type { SettingName } from "../setting-names";
import { CONFIG_CATALOG, type ConfigVariable } from "./catalog";
import type { EnvironmentSource } from "./environment";

/** A cataloged variable that configuration issues may name. */
export type IssueVariable = ConfigVariable & SettingName;

type Defaulted<T> = {
  [K in ConfigVariable]: (typeof CONFIG_CATALOG)[K] extends { default: T } ? K : never;
}[ConfigVariable];

const nonNegativeCount = z.int().min(0);
const timerDelay = z.int().min(1).max(MAX_TIMER_DELAY_MS);
const port = z.int().min(1).max(65_535);

export function catalogDefault<K extends Defaulted<number>>(name: K): number;
export function catalogDefault<K extends Defaulted<string>>(name: K): string;
export function catalogDefault(name: ConfigVariable): string | number | undefined {
  const entry = CONFIG_CATALOG[name];
  return "default" in entry ? entry.default : undefined;
}

/**
 * Typed readers over one environment source. Each reader names its variable
 * and the rule a value must meet; none returns or reports the rejected value.
 */
export function settingReader(source: EnvironmentSource) {
  const raw = (name: ConfigVariable): string | undefined => source()[name];
  const trimmed = (name: ConfigVariable): string | undefined => raw(name)?.trim() || undefined;
  const tokens = (name: ConfigVariable): string[] => raw(name)?.match(/[^\s,]+/g) ?? [];

  function required(name: IssueVariable): string {
    const value = trimmed(name);
    if (!value) throw new ConfigIssueError(name, "required");
    return value;
  }

  return {
    /** The value exactly as configured, for settings whose consumers own blank handling. */
    raw,
    /** The trimmed value, or undefined when unset or blank. */
    trimmed,
    required,
    /** Only the exact string "true" enables a flag. */
    flag: (name: ConfigVariable): boolean => raw(name) === "true",
    /** Comma- or whitespace-separated entries, in order, duplicates kept. */
    tokens,
    uniqueTokens: (name: ConfigVariable): string[] => [...new Set(tokens(name))],
    /** Comma-separated entries exactly as written, including blanks. */
    commaEntries: (name: ConfigVariable): string[] => (raw(name) ?? "").split(","),
    positiveInteger: (name: IssueVariable & Defaulted<number>): number =>
      readPositiveIntegerSetting(name, raw(name), catalogDefault(name)),
    /** A count where zero disables a limit; an unusable value keeps the default. */
    lenientCount(name: Defaulted<number>): number {
      const value = raw(name);
      if (value === undefined || value.trim() === "") return catalogDefault(name);
      return nonNegativeCount.safeParse(Number(value)).data ?? catalogDefault(name);
    },
    /** A timer delay in milliseconds; an unusable value keeps the default. */
    lenientTimeoutMs: (name: Defaulted<number>): number =>
      timerDelay.safeParse(Number(raw(name))).data ?? catalogDefault(name),
    port(name: IssueVariable & Defaulted<number>): number {
      const value = raw(name);
      if (!value?.trim()) return catalogDefault(name);
      const parsed = port.safeParse(Number(value));
      if (!parsed.success) throw new ConfigIssueError(name, "port");
      return parsed.data;
    },
    /** A required absolute directory on this host, resolved. */
    localDirectory(name: IssueVariable): string {
      const directory = required(name);
      if (!isAbsolute(directory)) throw new ConfigIssueError(name, "absolute-path");
      return resolve(directory);
    },
    /** An absolute directory on another host, without trailing slashes. */
    remoteDirectory(name: IssueVariable & Defaulted<string>): string {
      const directory = trimmed(name) || catalogDefault(name);
      if (!isAbsolute(directory)) throw new ConfigIssueError(name, "absolute-path");
      return directory.replace(/\/+$/, "");
    },
  };
}

export type SettingReader = ReturnType<typeof settingReader>;

/** Decode a PEM value that may be base64-encoded to survive single-line environments. */
export function decodeBase64Pem(raw: string): string {
  const decoded = Buffer.from(raw, "base64").toString("utf-8");
  return decoded.startsWith("-----BEGIN ") ? decoded : raw;
}
