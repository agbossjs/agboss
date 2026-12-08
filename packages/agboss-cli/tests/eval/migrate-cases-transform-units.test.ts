/**
 * #1031, decisions 117 and 134: the transform of `agboss eval migrate-cases` — what a script has to export, what a record
 * becomes under it, and what is reported when it cannot be trusted: by the NAME of a case and of its fields, never a value.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import {
  migrateRecords,
  namesAfter,
  RecordChange,
  transformOf,
  type CaseTransform,
  type RecordOutcome,
} from "../../src/eval/migrate-cases-transform.js";

const AT = { suite: "desk", dataset: "cases.jsonl" };
const keep: CaseTransform = (record) => record;

describe("the transform a script exports", () => {
  it("is its default export, else its transform export, when that is a function", () => {
    const fn = () => null;
    const other = () => null;

    expect(transformOf({ default: fn })).toBe(fn);
    expect(transformOf({ transform: fn })).toBe(fn);
    expect(transformOf({ default: fn, transform: other })).toBe(fn);
  });

  it("is none where the script exports no function, and the way to write one is said", () => {
    const problem = {
      problem: "the script exports no function: export default (record, site) => record | null",
    };

    for (const module of [
      {},
      { default: 5 },
      { default: "x" },
      { transform: {} },
      null,
      undefined,
      "m",
      [],
      7,
    ])
      expect(transformOf(module), JSON.stringify(module)).toEqual(problem);
    expect(transformOf({ default: null, transform: () => null })).toEqual(expect.any(Function));
  });
});

describe("the records a transform returns", () => {
  it("are one outcome each, in order: unchanged, rewritten under the same name, renamed, dropped", async () => {
    const transform: CaseTransform = (record) => {
      switch (record.name) {
        case "same":
          return record;
        case "rewrite":
          return { ...record, expect: "new" };
        case "rename":
          return { ...record, name: "renamed" };
        default:
          return null;
      }
    };
    const records = [
      { name: "same", expect: "a" },
      { name: "rewrite", expect: "a", task: "t" },
      { name: "rename", expect: "a" },
      { name: "drop", expect: "a" },
    ];

    const outcomes = (await migrateRecords(records, transform, AT)) as RecordOutcome[];

    expect(outcomes).toEqual([
      { index: 0, name: "same", change: RecordChange.Unchanged, fields: [], record: records[0] },
      {
        index: 1,
        name: "rewrite",
        change: RecordChange.Rewritten,
        fields: ["expect"],
        record: { name: "rewrite", expect: "new", task: "t" },
      },
      {
        index: 2,
        name: "rename",
        change: RecordChange.Renamed,
        newName: "renamed",
        fields: ["name"],
        record: { name: "renamed", expect: "a" },
      },
      { index: 3, name: "drop", change: RecordChange.Dropped, fields: [] },
    ]);
  });

  it("name the top-level fields that moved, sorted, whether they changed, appeared or went; a field set to nothing is a field that went", async () => {
    const transform: CaseTransform = (record) => ({
      name: record.name,
      zeta: "changed",
      alpha: record.alpha,
      added: 1,
      deep: { a: [1, 2] },
      same: { x: { y: 1 } },
    });

    const outcomes = (await migrateRecords(
      [
        {
          name: "c",
          alpha: "kept",
          zeta: "old",
          gone: true,
          deep: { a: [1] },
          same: { x: { y: 1 } },
        },
      ],
      transform,
      AT,
    )) as RecordOutcome[];

    expect(outcomes[0]?.fields).toEqual(["added", "deep", "gone", "zeta"]);
    expect(outcomes[0]?.change).toBe(RecordChange.Rewritten);
  });

  it("see an absent field and a null one alike: neither is a move", async () => {
    const outcomes = (await migrateRecords(
      [{ name: "c", note: null }],
      (record) => ({ name: record.name }),
      AT,
    )) as RecordOutcome[];

    expect(outcomes[0]).toMatchObject({ change: RecordChange.Unchanged, fields: [] });
  });

  it("are handed to the transform as a copy that it may change: the record before is the one compared", async () => {
    const records = [{ name: "c", list: [1] }];

    const outcomes = (await migrateRecords(
      records,
      (record) => {
        (record.list as number[]).push(2);
        return record;
      },
      AT,
    )) as RecordOutcome[];

    expect(records[0]).toEqual({ name: "c", list: [1] });
    expect(outcomes[0]).toMatchObject({ change: RecordChange.Rewritten, fields: ["list"] });
  });

  it("are told where each record is: the suite, the dataset and the place in it, with the transform awaited", async () => {
    const sites: unknown[] = [];

    await migrateRecords(
      [{ name: "a" }, { name: "b" }],
      async (record, site) => {
        sites.push(site);
        await Promise.resolve();
        return record;
      },
      AT,
    );

    expect(sites).toEqual([
      { suite: "desk", dataset: "cases.jsonl", index: 0 },
      { suite: "desk", dataset: "cases.jsonl", index: 1 },
    ]);
  });
});

describe("what makes a migration untrustworthy", () => {
  const problemOf = (
    records: unknown[],
    transform: CaseTransform = keep,
    ...rest: [("visible" | "class-only")?]
  ) => migrateRecords(records, transform, AT, ...rest);

  it("is a record that is no case with a text name, by its place, before the script is asked of it", async () => {
    let asked = 0;
    const transform: CaseTransform = (record) => {
      asked += 1;
      return record;
    };

    for (const record of [null, 5, "x", [], {}, { name: "" }, { name: 5 }])
      expect(await problemOf([{ name: "ok" }, record], transform), JSON.stringify(record)).toEqual({
        problem: "record 2 of cases.jsonl is not a case with a text name",
      });
    expect(asked).toBe(7);
  });

  it("is a transform that threw: the file, the case, the error's class and its message on a visible dataset", async () => {
    const boom = () => {
      throw new RangeError("out of range");
    };

    expect(await problemOf([{ name: "c1" }], boom)).toEqual({
      problem: 'the transform threw RangeError: out of range on case "c1" of cases.jsonl',
    });
    expect(
      await problemOf([{ name: "c1" }], () => {
        throw new TypeError("");
      }),
    ).toEqual({ problem: 'the transform threw TypeError on case "c1" of cases.jsonl' });
    expect(
      await problemOf([{ name: "c1" }], () => {
        throw asFixture<Error>({ note: "plain text" });
      }),
    ).toEqual({ problem: 'the transform threw a value on case "c1" of cases.jsonl' });
    expect(await problemOf([{ name: "c1" }], () => Promise.reject(new Error("late")))).toEqual({
      problem: 'the transform threw Error: late on case "c1" of cases.jsonl',
    });
  });

  it("is, on a custodian's dataset, the error's class alone: no message, no case, no place, even if error.name was overwritten", async () => {
    const secret = () => {
      throw new RangeError("the secret case says hello");
    };

    const problem = await problemOf([{ name: "secret-case" }], secret, "class-only");

    expect(problem).toEqual({ problem: "the transform threw RangeError" });
    expect(
      await problemOf(
        [{ name: "secret-case" }],
        () => {
          const poisoned = new TypeError("CANARY-message");
          poisoned.name = "CANARY-name";
          throw poisoned;
        },
        "class-only",
      ),
    ).toEqual({ problem: "the transform threw TypeError" });
    expect(
      await problemOf(
        [{ name: "secret-case" }],
        () => {
          const proto = Object.create(Error.prototype) as object;
          const anon = () => undefined;
          Object.defineProperty(anon, "name", { value: "" });
          Object.defineProperty(proto, "constructor", { value: anon });
          throw Object.create(proto) as Error;
        },
        "class-only",
      ),
    ).toEqual({ problem: "the transform threw Error" });
    expect(
      await problemOf(
        [{ name: "secret-case" }],
        () => {
          const proto = Object.create(Error.prototype) as object;
          Object.defineProperty(proto, "constructor", { value: null });
          throw Object.create(proto) as Error;
        },
        "class-only",
      ),
    ).toEqual({ problem: "the transform threw Error" });
    expect(
      await problemOf(
        [{ name: "s" }],
        () => {
          throw asFixture<Error>({ name: "CANARY-object", note: "x" });
        },
        "class-only",
      ),
    ).toEqual({ problem: "the transform threw a value" });
  });

  it("never names a record's index, case name or property path on a custodian's dataset when a record or return value is invalid", async () => {
    expect(await problemOf([{ name: "ok" }, { name: "" }], keep, "class-only")).toEqual({
      problem: "a hidden record of cases.jsonl is not a case with a text name",
    });
    expect(
      await problemOf(
        [{ name: "secret-a" }, { name: "secret-b" }],
        (record) => (record.name === "secret-b" ? 5 : record),
        "class-only",
      ),
    ).toEqual({
      problem: "the transform returned no record and not null on cases.jsonl",
    });
    expect(
      await problemOf(
        [{ name: "secret-a" }],
        (record) => ({ ...record, secretFieldCanary: () => 1 }),
        "class-only",
      ),
    ).toEqual({
      problem: "the transform returned something that is not data on cases.jsonl",
    });
    expect(await problemOf([{ name: "secret-a" }], () => ({ name: "" }), "class-only")).toEqual({
      problem: "the transform returned a record with no text name on cases.jsonl",
    });
  });

  it("is a transform that returned no record and not null, by the place of the record", async () => {
    for (const returned of [undefined, 5, "x", [], true])
      expect(
        await problemOf([{ name: "a" }, { name: "b" }], (record) =>
          record.name === "b" ? returned : record,
        ),
      ).toEqual({
        problem: "the transform returned no record and not null for record 2 of cases.jsonl",
      });
  });

  it("is a transform that returned something that is not data, by where in the record", async () => {
    expect(await problemOf([{ name: "a" }], (record) => ({ ...record, hook: () => 1 }))).toEqual({
      problem:
        "the transform returned something that is not data at hook of record 1 of cases.jsonl",
    });
    expect(
      await problemOf([{ name: "a" }], (record) => ({
        ...record,
        nested: { list: [1, new Date()] },
      })),
    ).toEqual({
      problem:
        "the transform returned something that is not data at nested.list[1] of record 1 of cases.jsonl",
    });
  });

  it("is a transform that returned a record with no text name", async () => {
    for (const name of [undefined, "", 5, null])
      expect(await problemOf([{ name: "a" }], () => ({ name }))).toEqual({
        problem: "the transform returned a record with no text name for record 1 of cases.jsonl",
      });
  });

  it("is the first of them: the records after it are not asked of the script", async () => {
    let asked = 0;

    await problemOf([{ name: "a" }, { name: "b" }, { name: "c" }], (record) => {
      asked += 1;
      if (record.name === "b") throw new Error("stop");
      return record;
    });

    expect(asked).toBe(2);
  });
});

describe("the names a migration leaves", () => {
  const outcome = (name: string, change: RecordChange, newName?: string): RecordOutcome => ({
    index: 0,
    name,
    change,
    ...(newName === undefined ? {} : { newName }),
    fields: [],
  });

  it("are the new name of a renamed record, the name of the others, none of a dropped one, in order", () => {
    expect(
      namesAfter([
        outcome("b", RecordChange.Unchanged),
        outcome("a", RecordChange.Renamed, "z"),
        outcome("gone", RecordChange.Dropped),
        outcome("c", RecordChange.Rewritten),
      ]),
    ).toEqual({ names: ["b", "z", "c"], twice: [] });
  });

  it("name the ones that are twice in the order of the names, not of the records", () => {
    expect(
      namesAfter([
        outcome("z", RecordChange.Unchanged),
        outcome("a", RecordChange.Unchanged),
        outcome("z", RecordChange.Unchanged),
        outcome("a", RecordChange.Unchanged),
        outcome("m", RecordChange.Unchanged),
        outcome("m", RecordChange.Unchanged),
      ]).twice,
    ).toEqual(["a", "m", "z"]);
  });

  it("name each that is twice, once, sorted: a dropped record's name does not count", () => {
    expect(
      namesAfter([
        outcome("b", RecordChange.Unchanged),
        outcome("a", RecordChange.Renamed, "b"),
        outcome("c", RecordChange.Unchanged),
        outcome("c2", RecordChange.Renamed, "c"),
        outcome("c3", RecordChange.Renamed, "c"),
        outcome("b", RecordChange.Dropped),
      ]),
    ).toEqual({ names: ["b", "b", "c", "c", "c"], twice: ["b", "c"] });
    expect(namesAfter([])).toEqual({ names: [], twice: [] });
  });
});
