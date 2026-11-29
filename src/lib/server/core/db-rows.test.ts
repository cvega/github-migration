import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  countRow,
  InvalidRowError,
  lenientNumber,
  lenientText,
  parseIdentifiedRow,
  parseRow,
  queryAggregate,
  queryAll,
  queryEach,
  queryOne,
  storedNumber,
  storedRowId,
  storedValue,
} from "./db";
import { deleteRetainedRecords, retentionWindow } from "./retention";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  db.run(`CREATE TABLE items (id TEXT, size REAL, secret TEXT);
    INSERT INTO items VALUES ('a', 1, 'token-a'), ('b', 9e999, 'token-b'), ('c', 'big', 'token-c')`);
});

afterEach(() => db.close());

const sizedItem = z.object({ id: z.string(), size: storedNumber }).describe("sized item");

function caught(read: () => unknown): Error {
  try {
    read();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("expected a failure");
}

describe("validated row queries", () => {
  test("returns the first row, or null when the statement returns none", () => {
    const statement = db.query("SELECT id, size FROM items WHERE id = ?");
    expect(queryOne(statement, sizedItem, "a")).toEqual({ id: "a", size: 1 });
    expect(queryOne(statement, sizedItem, "b")).toEqual({ id: "b", size: Infinity });
    expect(queryOne(statement, sizedItem, "missing")).toBeNull();
  });

  test("names the schema without exposing stored values", () => {
    const error = caught(() =>
      queryAll(db.query("SELECT id, size, secret FROM items ORDER BY id"), sizedItem),
    );
    expect(error).toBeInstanceOf(InvalidRowError);
    expect(error.name).toBe("InvalidRowError");
    expect(error.message).toBe("Invalid stored sized item row");
    expect(JSON.stringify(error.cause)).not.toContain("token-c");
    expect(caught(() => parseRow(z.object({ id: z.number() }), { id: "x" })).message).toBe(
      "Invalid stored database row",
    );
  });

  test("streams rows and validates each as it is read", () => {
    const seen: string[] = [];
    const rows = queryEach(db.query("SELECT id, size FROM items ORDER BY id"), sizedItem);
    expect(() => {
      for (const row of rows) seen.push(row.id);
    }).toThrow(InvalidRowError);
    expect(seen).toEqual(["a", "b"]);
  });

  test("requires the single row an aggregate returns", () => {
    expect(queryAggregate(db.query("SELECT count(*) AS count FROM items"), countRow)).toEqual({
      count: 3,
    });
    expect(
      caught(() => queryAggregate(db.query("SELECT 1 AS count WHERE 0"), countRow)).message,
    ).toBe("Missing stored row count row");
    expect(
      caught(() => queryAggregate(db.query("SELECT 1 AS count WHERE 0"), z.object({}))).message,
    ).toBe("Missing stored aggregate row");
  });

  test("reads unusable nullable columns as null and accepts any SQLite value", () => {
    const columns = z.object({ text: lenientText, number: lenientNumber, any: storedValue });
    expect(columns.parse({ text: 1, number: "2", any: new Uint8Array([1]) })).toEqual({
      text: null,
      number: null,
      any: new Uint8Array([1]),
    });
    expect(columns.parse({ text: "t", number: 2, any: 3n })).toEqual({
      text: "t",
      number: 2,
      any: 3n,
    });
    expect(() => storedValue.parse(undefined)).toThrow();
  });

  test("names an identified row by its first failing column", () => {
    const schema = z.object({
      id: z.string({ error: "missing id" }),
      size: z.number({ error: "invalid size" }),
      kind: z.string({ error: "missing kind" }),
    });
    expect(parseIdentifiedRow(schema, { id: "a", size: 1, kind: "k" }, "item")).toEqual({
      id: "a",
      size: 1,
      kind: "k",
    });
    const error = caught(() => parseIdentifiedRow(schema, { id: "a", size: "x" }, "item"));
    expect(error).toBeInstanceOf(InvalidRowError);
    expect(error.message).toBe("Invalid item row a: invalid size");
    expect(caught(() => parseIdentifiedRow(schema, { size: 1 }, "item")).message).toBe(
      "Invalid item row: missing id",
    );
    expect(storedRowId({ id: 7 })).toBe("7");
    expect(storedRowId(null)).toBe("undefined");
  });
});

describe("retention", () => {
  const defaults = { maxAgeDays: () => 90, maxCount: () => 100 };

  test("uses supplied limits before configured defaults", () => {
    const nowMs = Date.parse("2026-08-10T00:00:00.000Z");
    expect(retentionWindow({ nowMs }, defaults)).toEqual({
      maxAgeDays: 90,
      maxCount: 100,
      cutoff: "2026-05-12T00:00:00.000Z",
    });
    expect(retentionWindow({ nowMs, maxAgeDays: 1, maxCount: 0 }, defaults)).toEqual({
      maxAgeDays: 1,
      maxCount: 0,
      cutoff: "2026-08-09T00:00:00.000Z",
    });
    expect(retentionWindow({ maxAgeDays: 0, maxCount: 0 }, defaults)).toBeNull();
    let read = false;
    retentionWindow(
      { maxAgeDays: 1, maxCount: 1 },
      {
        maxAgeDays: () => {
          read = true;
          return 0;
        },
        maxCount: () => 0,
      },
    );
    expect(read).toBe(false);
  });

  test("deletes each record's rows in statement order", () => {
    db.run(`CREATE TABLE child (id TEXT); CREATE TABLE parent (id TEXT);
      INSERT INTO child VALUES ('a'), ('b'), ('c'); INSERT INTO parent VALUES ('a'), ('b'), ('c')`);
    deleteRetainedRecords(
      db,
      ["a", "c"],
      ["DELETE FROM child WHERE id = ?", "DELETE FROM parent WHERE id = ?"],
    );
    expect(db.query("SELECT id FROM child").all()).toEqual([{ id: "b" }]);
    expect(db.query("SELECT id FROM parent").all()).toEqual([{ id: "b" }]);
  });
});
