import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSource, textAfter } from "../../src/eval/migrate-cases-files.js";
import {
  migrateRecords,
  namesAfter,
  RecordChange,
  transformOf,
  type CaseTransform,
  type RecordOutcome,
} from "../../src/eval/migrate-cases-transform.js";

/** #1031: what a transform made of the records, and the text of the dataset after it. */
const AT = { suite: "s", dataset: "cases.jsonl" };
const run = (transform: CaseTransform, records: readonly unknown[]) =>
  migrateRecords(records, transform, AT);

describe("transformOf", () => {
  it("takes the default export or `transform`, nothing else", () => {
    const fn = (): null => null;
    expect(transformOf({ default: fn })).toBe(fn);
    expect(transformOf({ transform: fn })).toBe(fn);
    expect(transformOf({ default: 1 })).toHaveProperty("problem");
    expect(transformOf(undefined)).toHaveProperty("problem");
  });
});

describe("migrateRecords", () => {
  it("tells unchanged (key order alone changes nothing), rewritten, renamed and dropped, by field name", async () => {
    const outcomes = await run(
      (record) =>
        record.name === "a"
          ? { turns: record.turns, name: "a" }
          : record.name === "b"
            ? { ...record, tier: "core" }
            : record.name === "c"
              ? { ...record, name: "c2" }
              : null,
      [
        { name: "a", turns: [1] },
        { name: "b", turns: [1] },
        { name: "c", turns: [1] },
        { name: "d" },
      ],
    );
    expect(outcomes).toMatchObject([
      { change: RecordChange.Unchanged, fields: [] },
      { change: RecordChange.Rewritten, fields: ["tier"] },
      { change: RecordChange.Renamed, newName: "c2", fields: ["name"] },
      { change: RecordChange.Dropped },
    ]);
  });

  it("a mutation in place of the copy it was given counts, the original is never touched", async () => {
    const original = { name: "a", n: 1 };
    const outcomes = await run(
      (record) => {
        record.n = 2;
        return record;
      },
      [original],
    );
    expect(outcomes).toMatchObject([{ change: RecordChange.Rewritten, fields: ["n"] }]);
    expect(original.n).toBe(1);
  });

  it.each([
    ["a record that is not a case", () => null, [5]],
    ["no text name", () => null, [{ name: "" }]],
    [
      "a throw, by its class only",
      () => {
        throw new RangeError("leaky-9");
      },
      [{ name: "a" }],
    ],
    ["a non-record return", () => 3, [{ name: "a" }]],
    ["a function inside", (r: object) => ({ ...r, f: () => 1 }), [{ name: "a" }]],
    ["a nameless return", () => ({ x: 1 }), [{ name: "a" }]],
  ] as const)("refuses %s without a value of it", async (_why, transform, records) => {
    const outcomes = await run(transform, records);
    expect(outcomes).toHaveProperty("problem");
  });

  it("a throw names the case, the class and the message on a visible dataset; the class alone for a holdout", async () => {
    const boom = (): never => {
      throw new RangeError("leaky-9");
    };
    const records = [{ name: "case-a", turns: [{ input: "private" }] }];
    expect(await migrateRecords(records, boom, AT)).toEqual({
      problem: 'the transform threw RangeError: leaky-9 on case "case-a" of cases.jsonl',
    });
    expect(await migrateRecords(records, boom, AT, "class-only")).toEqual({
      problem: "the transform threw RangeError",
    });
  });

  it("an asynchronous transform is awaited", async () => {
    const outcomes = await run((r) => Promise.resolve({ ...r, tier: "full" }), [{ name: "a" }]);
    expect(outcomes).toMatchObject([{ change: RecordChange.Rewritten }]);
  });
});

describe("namesAfter", () => {
  it("leaves out the dropped and lists the names twice", () => {
    const outcomes = [
      { index: 0, name: "a", change: RecordChange.Renamed, newName: "b", fields: [] },
      { index: 1, name: "b", change: RecordChange.Unchanged, fields: [] },
      { index: 2, name: "c", change: RecordChange.Dropped, fields: [] },
    ] as const;
    expect(namesAfter(outcomes)).toEqual({ names: ["b", "b"], twice: ["b"] });
  });
});

describe("the text of a dataset after its outcomes", () => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-migrate-files-"));
  const source = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    const read = readSource(join(dir, name), dir);
    if ("problem" in read) throw new Error(read.problem);
    return read;
  };

  it("keeps an unchanged JSONL line, its blank lines and its CRLF; a dropped line goes", async () => {
    const text = '{"name":"a", "x": 1}\r\n\r\n{"name":"b"}\r\n{"name":"c"}\r\n';
    const one = source("a.jsonl", text);
    const outcomes = await run(
      (r) => (r.name === "b" ? { ...r, y: 2 } : r.name === "c" ? null : r),
      one.records,
    );
    expect(textAfter(one, outcomes as RecordOutcome[])).toBe(
      '{"name":"a", "x": 1}\r\n\r\n{"name":"b","y":2}\r\n',
    );
  });

  it("writes YAML whole, without the dropped", async () => {
    const one = source("a.yaml", "- name: a\n  x: 1\n- name: b\n");
    const outcomes = await run((r) => (r.name === "b" ? null : { ...r, x: 2 }), one.records);
    expect(textAfter(one, outcomes as RecordOutcome[])).toBe("- name: a\n  x: 2\n");
  });

  it("readSource refuses what the shared reader refuses, naming no value", () => {
    writeFileSync(join(dir, "bad.jsonl"), '{"name":"a"}\n{oops\n');
    expect(readSource(join(dir, "bad.jsonl"), dir)).toEqual({ problem: "line 2 is not JSON" });
    expect(readSource(join(dir, "missing.jsonl"), dir)).toEqual({ problem: "is not there" });
    expect(readSource(join(dir, "a.txt"), dir)).toHaveProperty("problem");
  });
});
