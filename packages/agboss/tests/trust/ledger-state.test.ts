/**
 * #1467 — what an item is, derived from verified records, and what the gate says of it. The records are made by hand
 * (verification is another suite's business): a record is an item, an id, the records it replaces, a kind, a hash and a signer.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import {
  ChangeKind,
  LedgerCode,
  parseLedger,
  type VerifiedLedger,
  type VerifiedRecord,
} from "../../src/trust/ledger.js";
import {
  ItemState,
  baselineItemIdOf,
  deriveStates,
  findingsOfStatuses,
  headsOf,
  linesMissingFrom,
  notAppendedFindings,
} from "../../src/trust/ledger-state.js";

const hashOf = (letter: string): string => letter.repeat(64);

function record(
  itemId: string,
  recordId: string,
  options: {
    previous?: string[];
    kind?: ChangeKind;
    hash?: string;
    signer?: "active" | "retired" | "revoked";
  } = {},
): VerifiedRecord {
  return asFixture<VerifiedRecord>({
    entry: {
      recordId,
      itemId,
      itemKind: "case",
      surfaceHash: options.hash ?? hashOf("a"),
      previousRecordIds: options.previous ?? [],
      changeKind: options.kind ?? ChangeKind.Structural,
    },
    batch: { batchId: `b-${recordId}`, timestamp: "T" },
    signer: { id: "alice", status: options.signer ?? "active" },
  });
}

const ledgerOf = (...records: VerifiedRecord[]): VerifiedLedger => ({
  batches: [],
  records: new Map(records.map((one) => [one.entry.recordId, one])),
  findings: [],
});

describe("headsOf", () => {
  it("a record another one replaces is no head; each item has its own heads, in file order", () => {
    const first = record("case:a", "r-1");
    const second = record("case:a", "r-2", { previous: ["r-1"] });
    const other = record("case:b", "r-3");
    const heads = headsOf(ledgerOf(first, second, other).records);
    expect([...heads.keys()]).toEqual(["case:a", "case:b"]);
    expect(heads.get("case:a")?.map((one) => one.entry.recordId)).toEqual(["r-2"]);
    expect(heads.get("case:b")?.map((one) => one.entry.recordId)).toEqual(["r-3"]);
  });

  it("two records that replace nothing and are replaced by nothing are both heads", () => {
    const heads = headsOf(ledgerOf(record("case:a", "r-1"), record("case:a", "r-2")).records);
    expect(heads.get("case:a")?.map((one) => one.entry.recordId)).toEqual(["r-1", "r-2"]);
  });
});

describe("deriveStates and a suite's baseline waivers (#864)", () => {
  it("baseline:<suite> is where waivers are recorded, not a surface: gone from the project it is never orphaned", () => {
    const waiver = record("baseline:desk-eval-suite", "r-1", { kind: ChangeKind.Waiver });
    const states = deriveStates(ledgerOf(waiver), []);

    expect(states).toStrictEqual([]);
    expect(findingsOfStatuses(states, { hasBaseline: true })).toStrictEqual([]);
    // an item that only looks like one is still the state machine's: a case named baseline
    expect(
      deriveStates(ledgerOf(record("case:baseline:x", "r-2")), []).map((one) => one.state),
    ).toEqual([ItemState.Orphaned]);
  });

  it("names the item of a suite's baseline", () => {
    expect(baselineItemIdOf("desk-eval-suite")).toBe("baseline:desk-eval-suite");
  });
});

describe("deriveStates", () => {
  it("an item with no record is a draft, whose status carries no `why`", () => {
    expect(deriveStates(ledgerOf(), [{ itemId: "case:a", hash: hashOf("a") }])).toStrictEqual([
      { itemId: "case:a", state: ItemState.Draft, current: hashOf("a"), heads: [] },
    ]);
  });

  it("an approved item has its head and no `why`", () => {
    const head = record("case:a", "r-1");
    expect(deriveStates(ledgerOf(head), [{ itemId: "case:a", hash: hashOf("a") }])).toStrictEqual([
      { itemId: "case:a", state: ItemState.Approved, current: hashOf("a"), heads: [head] },
    ]);
  });

  it("an item whose hash moved is stale because its surface changed", () => {
    const head = record("case:a", "r-1");
    expect(deriveStates(ledgerOf(head), [{ itemId: "case:a", hash: hashOf("b") }])).toStrictEqual([
      {
        itemId: "case:a",
        state: ItemState.Stale,
        current: hashOf("b"),
        heads: [head],
        why: "surface-changed",
      },
    ]);
  });

  it("an item whose head was signed by a revoked key is stale because of the signer, even with its hash unchanged", () => {
    const head = record("case:a", "r-1", { signer: "revoked" });
    const [one] = deriveStates(ledgerOf(head), [{ itemId: "case:a", hash: hashOf("a") }]);
    expect(one).toMatchObject({ state: ItemState.Stale, why: "signer-revoked" });
  });

  it("a key that was only retired still approves what it signed", () => {
    const head = record("case:a", "r-1", { signer: "retired" });
    expect(deriveStates(ledgerOf(head), [{ itemId: "case:a", hash: hashOf("a") }])[0]?.state).toBe(
      ItemState.Approved,
    );
  });

  it("a retirement record retires the item that still exists, whatever its hash is", () => {
    const head = record("case:a", "r-1", { kind: ChangeKind.Retire });
    for (const hash of [hashOf("a"), hashOf("b")])
      expect(deriveStates(ledgerOf(head), [{ itemId: "case:a", hash }])[0]).toMatchObject({
        state: ItemState.Retired,
      });
  });

  it("a retirement a revoked key signed makes the item stale, not retired", () => {
    const head = record("case:a", "r-1", { kind: ChangeKind.Retire, signer: "revoked" });
    expect(
      deriveStates(ledgerOf(head), [{ itemId: "case:a", hash: hashOf("a") }])[0],
    ).toMatchObject({
      state: ItemState.Stale,
      why: "signer-revoked",
    });
  });

  it("two heads are a fork, and a fork outranks a revoked signer and a retirement", () => {
    const one = record("case:a", "r-1", { signer: "revoked" });
    const two = record("case:a", "r-2", { kind: ChangeKind.Retire });
    const [status] = deriveStates(ledgerOf(one, two), [{ itemId: "case:a", hash: hashOf("a") }]);
    expect(status?.state).toBe(ItemState.Forked);
    expect(status?.heads).toEqual([one, two]);
    expect("why" in (status ?? {})).toBe(false);
  });

  it("an approved item that is gone is orphaned, with no current hash", () => {
    const head = record("case:a", "r-1");
    expect(deriveStates(ledgerOf(head), [])).toStrictEqual([
      { itemId: "case:a", state: ItemState.Orphaned, heads: [head] },
    ]);
  });

  it("an item that is gone and was retired by a live key is retired", () => {
    const head = record("case:a", "r-1", { kind: ChangeKind.Retire });
    expect(deriveStates(ledgerOf(head), [])[0]?.state).toBe(ItemState.Retired);
  });

  it("an item that is gone and was retired by a revoked key is orphaned", () => {
    const head = record("case:a", "r-1", { kind: ChangeKind.Retire, signer: "revoked" });
    expect(deriveStates(ledgerOf(head), [])[0]?.state).toBe(ItemState.Orphaned);
  });

  it("a rename record retires the old id as a retire does (#1031), and a revoked key's does not", () => {
    const head = record("case:a", "r-1", { kind: ChangeKind.Rename });
    expect(deriveStates(ledgerOf(head), [])[0]?.state).toBe(ItemState.Retired);
    expect(deriveStates(ledgerOf(head), [{ itemId: "case:a", hash: hashOf("b") }])[0]?.state).toBe(
      ItemState.Retired,
    );
    const revoked = record("case:a", "r-2", { kind: ChangeKind.Rename, signer: "revoked" });
    expect(deriveStates(ledgerOf(revoked), [])[0]?.state).toBe(ItemState.Orphaned);
  });

  it("an invariant-retire record retires an item as a retire does, still existing or gone, and a revoked key's does not", () => {
    const head = record("case:a", "r-1", { kind: ChangeKind.InvariantRetire });
    expect(deriveStates(ledgerOf(head), [{ itemId: "case:a", hash: hashOf("b") }])[0]?.state).toBe(
      ItemState.Retired,
    );
    expect(deriveStates(ledgerOf(head), [])[0]?.state).toBe(ItemState.Retired);
    const revoked = record("case:a", "r-2", {
      kind: ChangeKind.InvariantRetire,
      signer: "revoked",
    });
    expect(deriveStates(ledgerOf(revoked), [])[0]?.state).toBe(ItemState.Orphaned);
  });

  it("an item that is gone is retired only when every head retires it", () => {
    const retire = record("case:a", "r-1", { kind: ChangeKind.Retire });
    const keep = record("case:a", "r-2");
    expect(deriveStates(ledgerOf(retire, keep), [])[0]?.state).toBe(ItemState.Orphaned);
    expect(deriveStates(ledgerOf(keep, retire), [])[0]?.state).toBe(ItemState.Orphaned);
    const revoked = record("case:a", "r-3", { kind: ChangeKind.Retire, signer: "revoked" });
    expect(deriveStates(ledgerOf(retire, revoked), [])[0]?.state).toBe(ItemState.Orphaned);
    const another = record("case:a", "r-4", { kind: ChangeKind.Retire });
    expect(deriveStates(ledgerOf(retire, another), [])[0]?.state).toBe(ItemState.Retired);
  });

  it("the answer is ordered by item id, whatever order the items came in", () => {
    const ids = ["case:e", "case:b", "case:d", "case:a", "case:c", "case:f"];
    const gone = record("case:b2", "r-gone");
    const states = deriveStates(
      ledgerOf(gone),
      ids.map((itemId) => ({ itemId, hash: hashOf("a") })),
    );
    expect(states.map((one) => one.itemId)).toEqual([
      "case:a",
      "case:b",
      "case:b2",
      "case:c",
      "case:d",
      "case:e",
      "case:f",
    ]);
    const reversed = deriveStates(
      ledgerOf(gone),
      [...ids].reverse().map((itemId) => ({ itemId, hash: hashOf("a") })),
    );
    expect(reversed.map((one) => one.itemId)).toEqual(states.map((one) => one.itemId));
  });
});

describe("what the gate reports of a status", () => {
  const status = (state: ItemState, heads: VerifiedRecord[] = []) => ({
    itemId: "case:a",
    state,
    current: hashOf("b"),
    heads,
  });

  it("an approved and a retired item hold nothing", () => {
    expect(
      findingsOfStatuses([status(ItemState.Approved), status(ItemState.Retired)], {
        hasBaseline: true,
      }),
    ).toEqual([]);
  });

  it("a stale item names the record in force and the item", () => {
    const head = record("case:a", "r-1");
    expect(
      findingsOfStatuses([status(ItemState.Stale, [head])], { hasBaseline: true }),
    ).toStrictEqual([
      {
        code: LedgerCode.Stale,
        message:
          "[eval.approval-stale] case:a changed since record r-1 approved it: it holds the gate until it is signed again",
        severity: "error",
        itemId: "case:a",
        recordId: "r-1",
      },
    ]);
  });

  it("a stale item whose signer was revoked says so", () => {
    const head = record("case:a", "r-1");
    const found = findingsOfStatuses(
      [{ ...status(ItemState.Stale, [head]), why: "signer-revoked" }],
      {
        hasBaseline: true,
      },
    );
    expect(found[0]?.message).toBe(
      "[eval.approval-stale] case:a changed since record r-1 approved it (its signer was revoked): it holds the gate until it is signed again",
    );
    const changed = findingsOfStatuses(
      [{ ...status(ItemState.Stale, [head]), why: "surface-changed" }],
      {
        hasBaseline: true,
      },
    );
    expect(changed[0]?.message).not.toContain("revoked");
  });

  it("a stale status with no head still reports, naming no record", () => {
    expect(findingsOfStatuses([status(ItemState.Stale)], { hasBaseline: true })).toStrictEqual([
      {
        code: LedgerCode.Stale,
        message:
          "[eval.approval-stale] case:a changed since record ? approved it: it holds the gate until it is signed again",
        severity: "error",
        itemId: "case:a",
      },
    ]);
  });

  it("an orphaned item says what happened", () => {
    expect(findingsOfStatuses([status(ItemState.Orphaned)], { hasBaseline: true })).toStrictEqual([
      {
        code: LedgerCode.Orphaned,
        message: "[eval.approval-orphaned] case:a was approved and is gone, and nothing retired it",
        severity: "error",
        itemId: "case:a",
      },
    ]);
  });

  it("a fork names how many heads and which", () => {
    const heads = [record("case:a", "r-1"), record("case:a", "r-2"), record("case:a", "r-3")];
    expect(
      findingsOfStatuses([status(ItemState.Forked, heads)], { hasBaseline: true }),
    ).toStrictEqual([
      {
        code: LedgerCode.Forked,
        message:
          "[eval.approval-forked] case:a has 3 approval heads (r-1, r-2, r-3): one signature over its current surface that names both closes it",
        severity: "error",
        itemId: "case:a",
      },
    ]);
  });

  it("a draft is an error with a baseline and a warning, with a notice, without one", () => {
    expect(findingsOfStatuses([status(ItemState.Draft)], { hasBaseline: true })).toStrictEqual([
      {
        code: LedgerCode.Unsigned,
        message: "[eval.approval-unsigned] case:a has no approval",
        severity: "error",
        itemId: "case:a",
      },
    ]);
    expect(findingsOfStatuses([status(ItemState.Draft)], { hasBaseline: false })).toStrictEqual([
      {
        code: LedgerCode.Unsigned,
        message:
          "[eval.approval-unsigned] case:a has no approval (the project has no baseline yet: it counts, with this notice)",
        severity: "warning",
        itemId: "case:a",
      },
    ]);
  });
});

describe("a branch only appends", () => {
  it("lists the lines of the base the branch lacks, trimmed, with no blank lines, in the base's order", () => {
    expect(linesMissingFrom("  one \n\ntwo\nthree\n", "three\n")).toEqual(["one", "two"]);
    expect(linesMissingFrom("one\ntwo\n", "  two  \n\n  one")).toEqual([]);
    expect(linesMissingFrom("\n \n", "")).toEqual([]);
    // blank lines of the base are no lines to miss, though the branch has none of its own
    expect(linesMissingFrom("one\n\n  \n", "one")).toEqual([]);
    expect(linesMissingFrom("one\n\ntwo", "one")).toEqual(["two"]);
  });

  it("names the batch of each missing line, or says it is unreadable", () => {
    const base = `${JSON.stringify({ batchId: "b-1" })}\nnot json\n${JSON.stringify({ other: 1 })}\n`;
    expect(notAppendedFindings(base, "")).toStrictEqual([
      {
        code: LedgerCode.NotAppended,
        message:
          "[eval.ledger-not-appended] the ledger of the base branch has batch b-1, which this branch lacks: a branch only appends",
        severity: "error",
        batchId: "b-1",
      },
      {
        code: LedgerCode.NotAppended,
        message:
          "[eval.ledger-not-appended] the ledger of the base branch has batch (unreadable), which this branch lacks: a branch only appends",
        severity: "error",
        batchId: "(unreadable)",
      },
      {
        code: LedgerCode.NotAppended,
        message:
          "[eval.ledger-not-appended] the ledger of the base branch has batch (unreadable), which this branch lacks: a branch only appends",
        severity: "error",
        batchId: "(unreadable)",
      },
    ]);
  });

  it("a branch that kept every line says nothing", () => {
    expect(notAppendedFindings("a\nb\n", "a\nb\nc\n")).toEqual([]);
  });
});

describe("parseLedger", () => {
  const batch = { batchId: "b", signature: "s", entries: [] };

  it("reads the batch lines and skips blank ones", () => {
    const parsed = parseLedger(
      `\n${JSON.stringify(batch)}\n   \n${JSON.stringify({ ...batch, batchId: "c" })}\n`,
    );
    expect(parsed.batches.map((one) => one.batchId)).toEqual(["b", "c"]);
    expect(parsed.findings).toEqual([]);
  });

  it("reports every line that is not a batch, by its number, and reads on", () => {
    const text = [
      JSON.stringify(batch),
      "not json",
      "null",
      "[]",
      '"text"',
      JSON.stringify({ signature: "s", entries: [] }),
      JSON.stringify({ batchId: "b", entries: [] }),
      JSON.stringify({ batchId: "b", signature: "s" }),
      JSON.stringify({ batchId: 1, signature: "s", entries: [] }),
      JSON.stringify({ batchId: "b", signature: 2, entries: [] }),
      JSON.stringify({ batchId: "b", signature: "s", entries: {} }),
      JSON.stringify({ ...batch, batchId: "d" }),
    ].join("\n");
    const parsed = parseLedger(text);
    expect(parsed.batches.map((one) => one.batchId)).toEqual(["b", "d"]);
    expect(parsed.findings.map((one) => one.message)).toEqual(
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(
        (line) =>
          `[eval.ledger-malformed] line ${String(line)} of the ledger is not a batch record`,
      ),
    );
    expect(
      parsed.findings.every((one) => one.code === LedgerCode.Malformed && one.severity === "error"),
    ).toBe(true);
  });
});
