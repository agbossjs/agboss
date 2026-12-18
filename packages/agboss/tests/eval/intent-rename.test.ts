/**
 * #1031, decision 134: a `rename` record retires an old suite, case or judge into a new id in the batch that signs the new one.
 * It must name the new id, say why, sit beside the new item's own record (replacing nothing), keep the invariant flag and every
 * cohort, and move no part that says what is right. Records made by hand: the verification of signatures is another suite's.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import {
  ChangeKind,
  LedgerCode,
  type ApprovalLedgerEntry,
  type LedgerBatch,
  type VerifiedLedger,
  type VerifiedRecord,
} from "../../src/trust/ledger.js";
import { intentFindings, renameMovedWhy } from "../../src/eval/intent/index.js";

const OLD = "case:old-suite/refund";
const NEW = "case:new-suite/refund";
const PARTS = { turns: "t", expected: "e1", cohorts: "c" };

const entryOf = (over: Partial<ApprovalLedgerEntry>): ApprovalLedgerEntry =>
  asFixture<ApprovalLedgerEntry>({
    recordId: "r-x",
    itemId: OLD,
    itemKind: "case",
    surfaceHash: "h".repeat(64),
    previousRecordIds: [],
    changeKind: ChangeKind.Structural,
    ...over,
  });

interface Setup {
  readonly old?: Partial<ApprovalLedgerEntry>;
  readonly rename?: Partial<ApprovalLedgerEntry>;
  /** The new item's record in the batch; `false` leaves it out. */
  readonly added?: Partial<ApprovalLedgerEntry> | false;
}

/** The findings' codes of a ledger: the old item approved, then one batch that renames it and signs the new one. */
function findingsOf({ old = {}, rename = {}, added = {} }: Setup) {
  const first = entryOf({ recordId: "r-old", parts: PARTS, cohorts: ["*"], ...old });
  const firstBatch = asFixture<LedgerBatch>({ batchId: "b1", timestamp: "T1", entries: [first] });
  const renameEntry = entryOf({
    recordId: "r-rename",
    changeKind: ChangeKind.Rename,
    previousRecordIds: ["r-old"],
    renamedTo: NEW,
    reason: "renamed in the source",
    parts: PARTS,
    cohorts: ["*"],
    ...rename,
  });
  const newEntry =
    added === false
      ? []
      : [entryOf({ recordId: "r-new", itemId: NEW, parts: PARTS, cohorts: ["*"], ...added })];
  const batch = asFixture<LedgerBatch>({
    batchId: "b2",
    timestamp: "T2",
    entries: [renameEntry, ...newEntry],
  });
  const signer = { id: "alice", status: "active" };
  const records = [
    asFixture<VerifiedRecord>({ entry: first, batch: firstBatch, signer }),
    asFixture<VerifiedRecord>({ entry: renameEntry, batch, signer }),
  ];
  const ledger: VerifiedLedger = {
    batches: [firstBatch, batch],
    records: new Map(records.map((one) => [one.entry.recordId, one])),
    findings: [],
  };
  return intentFindings({ ledger, intents: new Map() });
}

const codesOf = (setup: Setup): LedgerCode[] => findingsOf(setup).map((one) => one.code);
/** The one finding's message: it names the record and the item, then says what is wrong. */
const messageOf = (setup: Setup): string => findingsOf(setup)[0]?.message ?? "";

const INVALID = [LedgerCode.RenameInvalid];

describe("a rename record", () => {
  it("that names the new item, says why, sits beside the new item's record and moves nothing is accepted", () => {
    expect(codesOf({})).toEqual([]);
    for (const itemKind of ["suite-policy", "judge"])
      expect(
        codesOf({
          old: { itemKind, itemId: `${itemKind}:old` },
          rename: { itemKind, itemId: `${itemKind}:old`, renamedTo: `${itemKind}:new` },
          added: { itemKind, itemId: `${itemKind}:new` },
        }),
        itemKind,
      ).toEqual([]);
  });

  it("names no other item, or no reason, or a kind that is not renamed", () => {
    for (const renamedTo of [undefined, "", OLD])
      expect(codesOf({ rename: { renamedTo } })).toEqual(INVALID);
    for (const reason of [undefined, "", "  "])
      expect(codesOf({ rename: { reason } })).toEqual(INVALID);
    expect(
      codesOf({
        old: { itemKind: "project-policy" },
        rename: { itemKind: "project-policy" },
        added: { itemKind: "project-policy" },
      }),
    ).toEqual(INVALID);
  });

  it("must have the new item's own record in its batch: not absent, not another kind, not replacing a record, not a retirement", () => {
    expect(codesOf({ added: false })).toEqual(INVALID);
    expect(codesOf({ added: { itemKind: "judge" } })).toEqual(INVALID);
    expect(codesOf({ added: { previousRecordIds: ["r-old"] } })).toEqual(INVALID);
    expect(codesOf({ added: { changeKind: ChangeKind.Retire } })).toEqual(INVALID);
    expect(codesOf({ added: { changeKind: ChangeKind.Rename } })).toEqual(INVALID);
    expect(codesOf({ added: { itemId: "case:other/refund" } })).toEqual(INVALID);
  });

  it("keeps the invariant flag: an invariant is not turned into an ordinary case by a rename", () => {
    const old = { isInvariant: true, cohorts: ["*", "invariant:true"] };
    expect(codesOf({ old, added: { cohorts: ["*", "invariant:true"] } })).toEqual(INVALID);
    expect(
      codesOf({ old, added: { isInvariant: true, cohorts: ["*", "invariant:true"] } }),
    ).toEqual([]);
  });

  it("keeps every cohort the old item had", () => {
    const old = { cohorts: ["*", "region:eu"] };
    expect(codesOf({ old, added: { cohorts: ["*"] } })).toEqual(INVALID);
    expect(codesOf({ old, added: { cohorts: undefined } })).toEqual(INVALID);
    expect(codesOf({ old, added: { cohorts: ["*", "region:eu", "tag:x"] } })).toEqual([]);
  });

  it("#1589: keeps every node the old item ran; an old item that recorded none asks nothing", () => {
    const old = { nodes: ["node-a", "node-b"] };
    expect(codesOf({ old, added: { nodes: ["node-a"] } })).toEqual(INVALID);
    expect(codesOf({ old, added: { nodes: undefined } })).toEqual(INVALID);
    expect(codesOf({ old, added: { nodes: ["node-a", "node-b", "node-c"] } })).toEqual([]);
    expect(codesOf({ added: { nodes: undefined } })).toEqual([]);
    // and says which item and what it must keep
    expect(
      renameMovedWhy([{ nodes: ["a", "b"] }], {
        itemId: "case:x/new",
        itemKind: "case",
        nodes: ["a"],
        parts: { expected: "e" },
      }),
    ).toBe("case:x/new must run every node the old item did");
  });

  it("moves no part that says what is right, and records the parts to prove it", () => {
    expect(codesOf({ added: { parts: { ...PARTS, expected: "e2" } } })).toEqual(INVALID);
    expect(codesOf({ added: { parts: undefined } })).toEqual(INVALID);
    expect(codesOf({ old: { parts: undefined } })).toEqual(INVALID);
    // a part that is not semantic may move (an input, a name inside the policy)
    expect(codesOf({ added: { parts: { ...PARTS, turns: "t2" } } })).toEqual([]);
  });

  it("an old item nobody signed is renamed to nothing it needs to keep, but still names its new item", () => {
    const only = asFixture<LedgerBatch>({
      batchId: "b2",
      timestamp: "T2",
      entries: [
        entryOf({
          recordId: "r-rename",
          changeKind: ChangeKind.Rename,
          renamedTo: NEW,
          reason: "x",
        }),
      ],
    });
    const record = asFixture<VerifiedRecord>({
      entry: only.entries[0],
      batch: only,
      signer: { id: "a", status: "active" },
    });
    const ledger: VerifiedLedger = {
      batches: [only],
      records: new Map([["r-rename", record]]),
      findings: [],
    };
    expect(intentFindings({ ledger, intents: new Map() }).map((one) => one.code)).toEqual(INVALID);
  });
});

describe("what a rename finding says", () => {
  const head = `record r-rename renames ${OLD}: `;

  it("names the record and the item, then the reason, for each way a rename fails", () => {
    for (const renamedTo of [undefined, "", OLD])
      expect(messageOf({ rename: { renamedTo } })).toContain(
        `${head}it names no other item it became`,
      );
    expect(messageOf({ rename: { itemKind: "project-policy" } })).toContain(
      `${head}a project-policy is not renamed`,
    );
    expect(messageOf({ rename: { reason: " " } })).toContain(`${head}a rename says why`);
    expect(messageOf({ added: false })).toContain(
      `${head}its batch holds no new record of ${NEW}, which replaces nothing`,
    );
    expect(
      messageOf({
        old: { isInvariant: true, cohorts: ["*", "invariant:true"] },
        added: { cohorts: ["*", "invariant:true"] },
      }),
    ).toContain(`${head}${NEW} must keep the invariant flag the old item had`);
    expect(
      messageOf({ old: { cohorts: ["*", "region:eu"] }, added: { cohorts: ["*"] } }),
    ).toContain(`${head}${NEW} must be in every cohort the old item was in`);
    expect(messageOf({ added: { parts: { ...PARTS, expected: "e2" } } })).toContain(
      `${head}${NEW} differs from the old item in a part that says what is right`,
    );
  });

  it("an old item that recorded no cohorts asks none of the new one", () => {
    expect(codesOf({ old: { cohorts: undefined }, added: { cohorts: [] } })).toEqual([]);
    expect(codesOf({ old: { cohorts: undefined }, added: { cohorts: undefined } })).toEqual([]);
  });
});

describe("renameMovedWhy over every record the old item replaces", () => {
  const entry = (over: object) => ({ parts: PARTS, cohorts: ["*"], ...over });
  const renamed = { itemId: NEW, itemKind: "case", parts: PARTS, cohorts: ["*"] };

  it("one invariant among several live records is enough to ask the flag of the new item", () => {
    const live = [entry({}), entry({ isInvariant: true })];
    expect(renameMovedWhy(live, renamed)).toContain("invariant flag");
    expect(renameMovedWhy(live, { ...renamed, isInvariant: true })).toBeUndefined();
  });

  it("one record among several that moved a part that says what is right is enough to refuse", () => {
    const live = [entry({}), entry({ parts: { ...PARTS, expected: "e0" } })];
    expect(renameMovedWhy(live, renamed)).toContain("part that says what is right");
    expect(renameMovedWhy([entry({}), entry({})], renamed)).toBeUndefined();
  });
});
