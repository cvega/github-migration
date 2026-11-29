import { describe, expect, test } from "bun:test";
import {
  ConfigIssueError,
  collectConfigIssues,
  configIssueText,
  readPositiveIntegerSetting,
} from "./config-issue";

// Inert fixtures shaped like credentials; none is a supported setting name.
const TOKEN = "ghp_inertFixture0123456789abcdefghijkl";
const UNRECOGNIZED = [
  TOKEN.toUpperCase(),
  "GHP_INERTFIXTURE0123456789ABCDEFGHIJKL",
  "SYNTHETIC_CREDENTIAL_SHAPED_VALUE_0123456789",
  "ARCHIVE_DIR_",
  "NOT_A_SUPPORTED_SETTING",
];

describe("configuration issues", () => {
  test("describe a variable and a fixed rule only", () => {
    const error = new ConfigIssueError("ARCHIVE_DIR", "absolute-path");
    expect(error.message).toBe("ARCHIVE_DIR must be an absolute path");
    expect(error.issue).toEqual({ variable: "ARCHIVE_DIR", text: error.message });
  });

  test("refuses a variable name that could carry a value", () => {
    expect(() => new ConfigIssueError("ARCHIVE_DIR=/srv/private" as never, "required")).toThrow(
      /environment variable name/,
    );
    expect(() => new ConfigIssueError("lower_case" as never, "required")).toThrow(
      /environment variable name/,
    );
  });

  test("collects one issue per failing check and ignores passing checks", () => {
    const issues = collectConfigIssues([
      () => "ok",
      () => {
        throw new ConfigIssueError("EXPORTER_ARCHIVE_VOLUME", "required");
      },
      () => {
        throw new ConfigIssueError("ARCHIVE_DIR", "absolute-path");
      },
    ]);
    expect(issues.map((issue) => issue.text)).toEqual([
      "EXPORTER_ARCHIVE_VOLUME is required",
      "ARCHIVE_DIR must be an absolute path",
    ]);
  });

  test("reports unexpected errors generically without echoing their message", () => {
    const issues = collectConfigIssues([
      () => {
        throw new TypeError("Invalid URL: https://user:synthetic-secret@example.invalid");
      },
    ]);
    expect(issues).toEqual([{ variable: null, text: "Configuration is invalid" }]);
  });

  test("names only supported settings, so a credential-shaped string cannot become one", () => {
    for (const value of UNRECOGNIZED) {
      for (const make of [
        () => new ConfigIssueError(value as never, "required"),
        () => configIssueText(value as never, "port"),
        () => readPositiveIntegerSetting(value as never, "0", 1),
      ]) {
        let thrown: unknown;
        try {
          make();
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(TypeError);
        expect((thrown as Error).message).not.toContain(value);
        expect(thrown).not.toBeInstanceOf(ConfigIssueError);
      }
    }
  });

  test("a look-alike error is reported generically", () => {
    const spoof = Object.assign(Object.create(ConfigIssueError.prototype), {
      issue: { variable: "ARCHIVE_DIR", text: `ARCHIVE_DIR is ${TOKEN}` },
    });
    expect(
      collectConfigIssues([
        () => {
          throw spoof;
        },
      ]),
    ).toEqual([{ variable: null, text: "Configuration is invalid" }]);
  });

  test("an issue cannot be rewritten after creation", () => {
    const error = new ConfigIssueError("ARCHIVE_DIR", "absolute-path");
    expect(() => {
      (error.issue as { text: string }).text = TOKEN;
    }).toThrow(TypeError);
    expect(() => {
      (error as { message: string }).message = TOKEN;
    }).toThrow(TypeError);
    expect(() => {
      (error as { issue: unknown }).issue = { variable: null, text: TOKEN };
    }).toThrow(TypeError);
    const [issue] = collectConfigIssues([
      () => {
        throw error;
      },
    ]);
    expect(issue).toEqual({
      variable: "ARCHIVE_DIR",
      text: "ARCHIVE_DIR must be an absolute path",
    });
    expect(Object.isFrozen(issue)).toBe(true);
  });
});
