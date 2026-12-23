/**
 * #1366 (fence-config shard) — the retention option on its own, each rule over plain values: the defaults filled in
 * (the files as long as the tasks), what a retention may not be (not a positive finite duration, a century or more, at
 * or below the lease for the rows a fenced write relies on), the file retention above the task's, an option of before
 * #834 refused where it went, and the names the sweep reads.
 */
import { describe, expect, it } from "vitest";
import {
  assembledRetentionsOf,
  DEFAULT_RETENTION,
  isPlainObject,
  movedRetentionViolations,
  retentionOf,
  retentionViolations,
  StreamRetention,
} from "../../src/application/retention.js";
import { days, hours, minutes, ms, seconds, Ttl } from "../../src/units/index.js";

const CODE = "application.retention-invalid";
const DEFAULT_HINT =
  "@Application({ retention: { pauseRecords: hours(24), auditLog: hours(24) } })";
const hint = (...fields: string[]): string =>
  `@Application({ retention: { ${fields.map((field) => `${field}: hours(24)`).join(", ")} } })`;
const messagesOf = (application: string, options: unknown): string[] =>
  retentionViolations(application, options).map((found) => found.message);

describe("#1366: the retentions with their defaults", () => {
  it("every one that is not given is its default; execution records are kept only when asked", () => {
    const out = retentionOf(undefined);

    expect(out).toEqual({ ...DEFAULT_RETENTION });
    expect(Object.keys(out)).not.toContain("executionRecords");
  });

  it("each one given is the one used", () => {
    const given = {
      pauseRecords: hours(1),
      executionRecords: hours(2),
      auditLog: hours(3),
      costLedgerEntries: hours(4),
    };

    expect(retentionOf(given)).toEqual({
      ...given,
      sweepBudgetPerTick: DEFAULT_RETENTION.sweepBudgetPerTick,
      maxStreamEventsPerTree: 10_000,
      experiments: days(30),
    });
  });

  it("idleThreadTtl (#1030) is kept only as a duration: Ttl.Forever, its default, leaves it unset", () => {
    expect(retentionOf({ idleThreadTtl: hours(5) }).idleThreadTtl).toBe(hours(5));
    expect(Object.keys(retentionOf({ idleThreadTtl: Ttl.Forever }))).not.toContain("idleThreadTtl");
    expect(assembledRetentionsOf(retentionOf({ idleThreadTtl: hours(5) })).idleThreadTtl).toBe(
      hours(5),
    );
    expect(Object.keys(assembledRetentionsOf(retentionOf(undefined)))).not.toContain(
      "idleThreadTtl",
    );
    expect(retentionViolations("app", { idleThreadTtl: Ttl.Forever })).toEqual([]);
    expect(messagesOf("app", { idleThreadTtl: 0 })).toEqual([
      `its retention.idleThreadTtl is 0, not a positive duration — ${hint("idleThreadTtl")}`,
    ]);
    expect(messagesOf("app", { idleThreadTtl: "forever-ish" })).toHaveLength(1);
  });

  it("fullPayloadGraceWindow (#865) is opt-in: Ttl.Forever, its default, leaves it unset; a positive duration is kept", () => {
    expect(retentionOf({ fullPayloadGraceWindow: hours(72) }).fullPayloadGraceWindow).toBe(
      hours(72),
    );
    expect(Object.keys(retentionOf(undefined))).not.toContain("fullPayloadGraceWindow");
    expect(Object.keys(retentionOf({ fullPayloadGraceWindow: Ttl.Forever }))).not.toContain(
      "fullPayloadGraceWindow",
    );
    expect(
      assembledRetentionsOf(retentionOf({ fullPayloadGraceWindow: hours(72) }))
        .fullPayloadGraceWindow,
    ).toBe(hours(72));
    expect(Object.keys(assembledRetentionsOf(retentionOf(undefined)))).not.toContain(
      "fullPayloadGraceWindow",
    );
    expect(retentionViolations("app", { fullPayloadGraceWindow: Ttl.Forever })).toEqual([]);
    expect(messagesOf("app", { fullPayloadGraceWindow: 0 })).toEqual([
      `its retention.fullPayloadGraceWindow is 0, not a positive duration — ${hint("fullPayloadGraceWindow")}`,
    ]);
    expect(messagesOf("app", { fullPayloadGraceWindow: "forever-ish" })).toHaveLength(1);
  });

  it.each(["pauseRecords", "executionRecords", "auditLog", "costLedgerEntries"])(
    "Ttl.Forever is refused on %s — only idleThreadTtl and fullPayloadGraceWindow accept it",
    (field) => {
      expect(messagesOf("app", { [field]: Ttl.Forever })).toEqual([
        `its retention.${field} is "forever", not a positive duration — ${hint(field)}`,
      ]);
    },
  );

  it("is read by the sweep under its own names, execution records only when kept", () => {
    const kept = assembledRetentionsOf(retentionOf({ executionRecords: hours(2) }));
    const none = assembledRetentionsOf(retentionOf(undefined));

    expect(kept).toEqual({
      pauseRecordRetention: DEFAULT_RETENTION.pauseRecords,
      executionRecordRetention: hours(2),
      auditLogRetention: DEFAULT_RETENTION.auditLog,
      ledgerEntryRetention: DEFAULT_RETENTION.costLedgerEntries,
      sweepBudgetPerTick: DEFAULT_RETENTION.sweepBudgetPerTick,
      maxStreamEventsPerTree: 10_000,
      experimentRetention: days(30),
    });
    expect(Object.keys(none)).not.toContain("executionRecordRetention");
  });
});

describe("#1613: the execution stream's retentions", () => {
  it("executionStream is opt-in: unset records nothing; a duration or WhenTreeEnds is kept and read by the sweep's names", () => {
    expect(Object.keys(retentionOf(undefined))).not.toContain("executionStream");
    expect(retentionOf({ executionStream: hours(1) }).executionStream).toBe(hours(1));
    expect(retentionOf({ executionStream: StreamRetention.WhenTreeEnds }).executionStream).toBe(
      StreamRetention.WhenTreeEnds,
    );
    expect(
      assembledRetentionsOf(retentionOf({ executionStream: hours(1) })).executionStreamRetention,
    ).toBe(hours(1));
    expect(Object.keys(assembledRetentionsOf(retentionOf(undefined)))).not.toContain(
      "executionStreamRetention",
    );
    expect(retentionViolations("app", { executionStream: StreamRetention.WhenTreeEnds })).toEqual(
      [],
    );
    expect(retentionViolations("app", { executionStream: hours(1) })).toEqual([]);
  });

  it("executionStream is no zero, no Ttl.None and no Ttl.Forever: a positive duration or WhenTreeEnds", () => {
    for (const value of [0, Ttl.None, Ttl.Forever, "never"])
      expect(messagesOf("app", { executionStream: value })).toHaveLength(1);
    expect(messagesOf("app", { executionStream: 0 })).toEqual([
      `its retention.executionStream is 0, not a positive duration — ${hint("executionStream")}`,
    ]);
  });

  it("maxStreamEventsPerTree is a whole number from 100 to 100,000, 10,000 when not given", () => {
    expect(retentionOf({ maxStreamEventsPerTree: 250 }).maxStreamEventsPerTree).toBe(250);
    expect(assembledRetentionsOf(retentionOf(undefined)).maxStreamEventsPerTree).toBe(10_000);
    for (const ok of [100, 100_000, 5000])
      expect(retentionViolations("app", { maxStreamEventsPerTree: ok })).toEqual([]);
    for (const bad of [99, 100_001, 1.5, 100.5, "many", "500", -5, Number.NaN])
      expect(messagesOf("app", { maxStreamEventsPerTree: bad })).toEqual([
        expect.stringContaining("its retention.maxStreamEventsPerTree is "),
      ]);
    expect(messagesOf("app", { maxStreamEventsPerTree: 99 })).toEqual([
      `its retention.maxStreamEventsPerTree is 99, not a whole number from 100 to 100000 — ${hint("maxStreamEventsPerTree")}`,
    ]);
  });
});

describe("#1366: what a retention may not be", () => {
  it("nothing is wrong with none, or with positive durations above the lease", () => {
    expect(retentionViolations("app", undefined)).toEqual([]);
    expect(retentionViolations("app", {})).toEqual([]);
    expect(retentionViolations("app", { pauseRecords: hours(1), auditLog: seconds(1) })).toEqual(
      [],
    );
  });

  it("an option that is no object of retentions is refused, shown as it is", () => {
    expect(messagesOf("app", "a day")).toEqual([
      `its retention is "a day", not an object of retentions — ${DEFAULT_HINT}`,
    ]);
    expect(messagesOf("app", [])).toEqual([
      `its retention is an array, not an object of retentions — ${DEFAULT_HINT}`,
    ]);
    expect(messagesOf("app", new Map())).toEqual([
      `its retention is a Map, not an object of retentions — ${DEFAULT_HINT}`,
    ]);
    expect(retentionViolations("app", Object.create(null) as object)).toEqual([]);
  });

  it("is a violation of the application, with its code", () => {
    expect(retentionViolations("desk", { auditLog: 0 })).toEqual([
      expect.objectContaining({ code: CODE, nodes: ["desk"] }),
    ]);
  });

  it.each([
    ["zero", 0, "is 0, not a positive duration"],
    ["negative", -5, "is -5, not a positive duration"],
    ["not finite", Number.POSITIVE_INFINITY, "is Infinity, not a positive duration"],
    ["not a number", "day", 'is "day", not a positive duration'],
  ])(
    "a retention that is %s is refused, with the fix for that field only",
    (_why, value, problem) => {
      expect(messagesOf("app", { auditLog: value })).toEqual([
        `its retention.auditLog ${problem} — ${hint("auditLog")}`,
      ]);
    },
  );

  it("beyond a century is not a duration a cutoff can hold, and a century is", () => {
    const century = hours(24 * 365 * 100);

    expect(messagesOf("app", { auditLog: century + 1 })).toEqual([
      `its retention.auditLog is ${String(century + 1)} ms, above a century (${String(century)} ms) — a cutoff a date cannot hold — ${hint("auditLog")}`,
    ]);
    expect(retentionViolations("app", { auditLog: century })).toEqual([]);
  });

  it.each(["costLedgerEntries"])(
    "%s, which a fenced write relies on, is above the lease: 30 s is refused, one millisecond more is not",
    (field) => {
      expect(messagesOf("app", { [field]: seconds(30) })).toEqual([
        `its retention.${field} is 30000 ms, not above the lease's 30000 ms — ${hint(field)}`,
      ]);
      expect(retentionViolations("app", { [field]: seconds(30) + 1 })).toEqual([]);
    },
  );

  it("the others may be under the lease", () => {
    expect(retentionViolations("app", { pauseRecords: seconds(1), auditLog: seconds(1) })).toEqual(
      [],
    );
  });

  it("a field it does not know is a typo, a renamed one says where it went; every problem comes at once", () => {
    expect(
      messagesOf("app", {
        auditlog: hours(1),
        leaseEvents: hours(1),
        meshAnswers: hours(1),
        pauseRecords: -1,
      }),
    ).toEqual([
      `its retention.auditlog is not a retention (pauseRecords, executionRecords, auditLog, costLedgerEntries, idleThreadTtl, fullPayloadGraceWindow, runTtl, sweepBudgetPerTick, executionStream, maxStreamEventsPerTree, experiments) — ${DEFAULT_HINT}`,
      `its retention.leaseEvents is renamed: the audit log's rows are kept for retention.auditLog — ${DEFAULT_HINT}`,
      `its retention.meshAnswers is renamed: how long a trusted request's answer is kept is @Mesh({ deduplicationTtl }) — ${DEFAULT_HINT}`,
      `its retention.pauseRecords is -1, not a positive duration — ${hint("pauseRecords")}`,
    ]);
  });
});

describe("#1366: an object of retentions", () => {
  it("is one made by a literal or with no prototype, never a value of another kind", () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
    for (const other of [
      undefined,
      null,
      "a day",
      5,
      true,
      [],
      new Map(),
      () => 1,
      new (class Own {
        readonly own = true;
      })(),
    ])
      expect(isPlainObject(other)).toBe(false);
  });

  it("a field named like a member of every object is a typo, not a renamed field", () => {
    expect(messagesOf("app", { toString: hours(1) })).toEqual([
      expect.stringContaining("its retention.toString is not a retention ("),
    ]);
  });
});

describe("#1366: an option of before #834", () => {
  it("is refused naming where it is now, for every one that moved", () => {
    const moved = {
      pauseRecordRetention: hours(1),
      executionRecordRetention: hours(1),
      leaseEventRetention: hours(1),
      ledgerEntryRetention: hours(1),
    };

    const found = movedRetentionViolations("desk", moved);

    expect(found.map((item) => item.message)).toEqual([
      "its pauseRecordRetention is gone — @Application({ retention: { pauseRecords } }) sets it now",
      "its executionRecordRetention is gone — @Application({ retention: { executionRecords } }) sets it now",
      "its leaseEventRetention is gone — @Application({ retention: { auditLog } }) sets it now",
      "its ledgerEntryRetention is gone — @Application({ retention: { costLedgerEntries } }) sets it now",
    ]);
    expect(found.every((item) => item.code === CODE && item.nodes[0] === "desk")).toBe(true);
  });

  it("an option that never held a retention, or holds none of those, is no violation", () => {
    expect(movedRetentionViolations("desk", {})).toEqual([]);
    expect(
      movedRetentionViolations("desk", { pauseRecords: { backend: "x" }, mesh: "on" }),
    ).toEqual([]);
    expect(movedRetentionViolations("desk", { pauseRecords: null, costLedgerEntries: 4 })).toEqual(
      [],
    );
  });
});

describe("#1661: runTtl and sweepBudgetPerTick", () => {
  it("runTtl is a duration, Ttl.None or Ttl.Forever; idleThreadTtl, its older name, answers where it is not set", () => {
    expect(retentionOf({ runTtl: Ttl.None }).runTtl).toBe(Ttl.None);
    expect(retentionOf({ runTtl: hours(1), idleThreadTtl: hours(2) }).runTtl).toBe(hours(1));
    expect(retentionOf({ idleThreadTtl: hours(2) }).runTtl).toBe(hours(2));
    expect(Object.keys(retentionOf({}))).not.toContain("runTtl");
    for (const runTtl of [hours(1), Ttl.None, Ttl.Forever])
      expect(retentionViolations("app", { runTtl })).toEqual([]);
  });

  it("sweepBudgetPerTick is from 100 ms to 10 s, and nothing else", () => {
    for (const ok of [ms(100), seconds(2), seconds(10)])
      expect(retentionViolations("app", { sweepBudgetPerTick: ok })).toEqual([]);
    for (const bad of [ms(99), ms(10_001), Number.NaN, 0, -5])
      expect(
        retentionViolations("app", { sweepBudgetPerTick: bad as never }).map(
          ({ message }) => message,
        )[0],
      ).toContain("retention.sweepBudgetPerTick");
  });

  it("the words of a sweep budget out of range say its figure and the range", () => {
    expect(messagesOf("app", { sweepBudgetPerTick: ms(99) })).toEqual([
      `its retention.sweepBudgetPerTick is 99 ms, outside 100 ms to 10000 ms — ${hint("sweepBudgetPerTick")}`,
    ]);
  });

  it("Ttl.None is for runTtl alone, and a number is checked by its own field's rule, not the sweep's", () => {
    expect(retentionViolations("app", { runTtl: Ttl.None })).toEqual([]);
    expect(messagesOf("app", { auditLog: Ttl.None as never })).toHaveLength(1);
    expect(messagesOf("app", { runTtl: "soon" as never })).toHaveLength(1);
    expect(messagesOf("app", { auditLog: -5 as never })).toHaveLength(1);
    expect(messagesOf("app", { auditLog: hours(2) })).toEqual([]);
    expect(messagesOf("app", { auditLog: -5 as never })[0]).not.toContain("outside");
    expect(messagesOf("app", { sweepBudgetPerTick: ms(99) })[0]).toContain("outside");
    expect(messagesOf("app", { sweepBudgetPerTick: "soon" as never })[0]).not.toContain("outside");
  });

  it("a runTtl given reaches the assembled retentions, and none given leaves no key", () => {
    expect(assembledRetentionsOf(retentionOf({ runTtl: hours(3) })).runTtl).toBe(hours(3));
    expect(Object.keys(assembledRetentionsOf(retentionOf({})))).not.toContain("runTtl");
  });
});
