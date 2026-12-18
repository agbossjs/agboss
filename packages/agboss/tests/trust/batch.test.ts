/**
 * #1467 — what a person reads before signing: the unsigned batch, the groups of changes and the items that wait.
 * The expected values are written out by hand, never derived from the code under test.
 */
import { createHash } from "node:crypto";
import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import {
  batchPayloadOf,
  groupChanges,
  lineOfBatch,
  textToSign,
  waitingOf,
  type ItemToSign,
  type SurfaceParts,
  type Waiting,
} from "../../src/trust/batch.js";
import {
  ChangeKind,
  ledgerPayloadOf,
  recordIdOf,
  type VerifiedRecord,
} from "../../src/trust/ledger.js";
import { ItemState, type ItemStatus } from "../../src/trust/ledger-state.js";

const GENESIS = "g".repeat(64);
const hashOf = (letter: string): string => letter.repeat(64);

/** A record as far as `batchPayloadOf` reads it: its id. */
const recordWithId = (recordId: string): VerifiedRecord =>
  ({ entry: { recordId } }) as VerifiedRecord;

describe("recordIdOf", () => {
  it("is r- and the first 32 hex digits of the SHA-256 of the entry's canonical text, predecessors sorted", () => {
    const text =
      '{"batchId":"b1","changeKind":"structural","itemId":"case:a","previousRecordIds":["r-1","r-2"],"surfaceHash":"h"}';
    const expected = `r-${createHash("sha256").update(text).digest("hex").slice(0, 32)}`;
    const id = recordIdOf("b1", {
      itemId: "case:a",
      surfaceHash: "h",
      previousRecordIds: ["r-2", "r-1"],
      changeKind: ChangeKind.Structural,
    });
    expect(id).toBe(expected);
    expect(id).toMatch(/^r-[0-9a-f]{32}$/);
  });

  it("does not reorder the caller's list", () => {
    const previous = ["r-2", "r-1"];
    recordIdOf("b", {
      itemId: "i",
      surfaceHash: "h",
      previousRecordIds: previous,
      changeKind: ChangeKind.Retire,
    });
    expect(previous).toEqual(["r-2", "r-1"]);
  });
});

describe("batchPayloadOf", () => {
  const base: ItemToSign = {
    itemId: "case:a",
    itemKind: "case",
    surfaceHash: hashOf("a"),
    previous: [],
    changeKind: ChangeKind.Structural,
  };

  it("an item with only the required fields leaves every optional field out of the entry", () => {
    const payload = batchPayloadOf(GENESIS, "SHA256:fp", "2026-02-01T00:00:00Z", [base], "batch-1");
    expect(payload).toStrictEqual({
      batchId: "batch-1",
      registryGenesisHash: GENESIS,
      signer: "SHA256:fp",
      timestamp: "2026-02-01T00:00:00Z",
      entries: [
        {
          recordId: recordIdOf("batch-1", {
            itemId: "case:a",
            surfaceHash: hashOf("a"),
            previousRecordIds: [],
            changeKind: ChangeKind.Structural,
          }),
          itemKind: "case",
          itemId: "case:a",
          surfaceHash: hashOf("a"),
          previousRecordIds: [],
          changeKind: ChangeKind.Structural,
        },
      ],
    });
  });

  it("every optional field given is carried into the entry as it is", () => {
    const payload = batchPayloadOf(
      GENESIS,
      "SHA256:fp",
      "2026-02-01T00:00:00Z",
      [
        {
          ...base,
          parts: { prompt: hashOf("p") },
          reason: "the refund rule changed",
          intentChangeId: "intent-7",
          isInvariant: false,
        },
      ],
      "batch-2",
    );
    const entry = payload.entries[0];
    expect(entry).toMatchObject({
      parts: { prompt: hashOf("p") },
      reason: "the refund rule changed",
      intentChangeId: "intent-7",
      isInvariant: false,
    });
  });

  it("each optional field is left out alone when only it is missing", () => {
    const full = {
      ...base,
      parts: { a: "1" },
      reason: "r",
      intentChangeId: "i",
      isInvariant: true,
      renamedTo: "case:new/a",
      preLooseningMetric: { cost: 1.5 },
      expiresAt: "2027-01-31T00:00:00.000Z",
    };
    const OPTIONAL = [
      "parts",
      "reason",
      "intentChangeId",
      "isInvariant",
      "renamedTo",
      "preLooseningMetric",
      "expiresAt",
    ] as const;
    for (const key of OPTIONAL) {
      const { [key]: _gone, ...rest } = full;
      const entry = batchPayloadOf(GENESIS, "fp", "t", [rest], "b").entries[0];
      expect(Object.keys(entry ?? {})).not.toContain(key);
      for (const other of OPTIONAL)
        if (other !== key) expect(Object.keys(entry ?? {})).toContain(other);
    }
  });

  it("a case's nodes are in the entry the signature covers, and out of the record id (#1589)", () => {
    const withNodes = { ...base, cohorts: ["*"], nodes: ["node-a", "node-b"] };
    const [entry] = batchPayloadOf(GENESIS, "fp", "t", [withNodes], "b").entries;
    expect(entry).toMatchObject({ cohorts: ["*"], nodes: ["node-a", "node-b"] });
    expect(textToSign(batchPayloadOf(GENESIS, "fp", "t", [withNodes], "b"))).toContain(
      '"nodes":["node-a","node-b"]',
    );
    // the id of a record that has none is the id it had before nodes were recorded
    const [bare] = batchPayloadOf(GENESIS, "fp", "t", [base], "b").entries;
    expect(entry?.recordId).toBe(bare?.recordId);
    expect(Object.keys(bare ?? {})).not.toContain("nodes");
    expect(Object.keys(bare ?? {})).not.toContain("cohorts");
    const { nodes: _gone, ...without } = withNodes;
    const [partial] = batchPayloadOf(GENESIS, "fp", "t", [without], "b").entries;
    expect(Object.keys(partial ?? {})).toContain("cohorts");
    expect(Object.keys(partial ?? {})).not.toContain("nodes");
  });

  it("a rename's new id is in the entry the signature covers (#1031)", () => {
    const payload = batchPayloadOf(
      GENESIS,
      "fp",
      "t",
      [{ ...base, changeKind: ChangeKind.Rename, renamedTo: "case:new/a", reason: "renamed" }],
      "b",
    );
    expect(payload.entries[0]).toMatchObject({ changeKind: "rename", renamedTo: "case:new/a" });
    expect(textToSign(payload)).toContain('"renamedTo":"case:new/a"');
  });

  it("a waiver's metrics and expiry are in the entry the signature covers (#864)", () => {
    const payload = batchPayloadOf(
      GENESIS,
      "fp",
      "t",
      [
        {
          ...base,
          changeKind: ChangeKind.Waiver,
          preLooseningMetric: { cost: 1.5, "pass-rate": 1 },
          expiresAt: "2027-01-31T00:00:00.000Z",
        },
      ],
      "b",
    );

    expect(payload.entries[0]).toMatchObject({
      changeKind: "waiver",
      preLooseningMetric: { cost: 1.5, "pass-rate": 1 },
      expiresAt: "2027-01-31T00:00:00.000Z",
    });
    expect(textToSign(payload)).toContain('"expiresAt":"2027-01-31T00:00:00.000Z"');
    expect(textToSign(payload)).toContain('"preLooseningMetric":{"cost":1.5,"pass-rate":1}');
  });

  it("names the replaced records sorted, every head of the item", () => {
    const payload = batchPayloadOf(
      GENESIS,
      "fp",
      "t",
      [{ ...base, previous: [recordWithId("r-b"), recordWithId("r-a"), recordWithId("r-c")] }],
      "b",
    );
    expect(payload.entries[0]?.previousRecordIds).toEqual(["r-a", "r-b", "r-c"]);
  });

  it("makes a fresh batch id when none is given, and two batches never share one", () => {
    const one = batchPayloadOf(GENESIS, "fp", "t", [base]);
    const two = batchPayloadOf(GENESIS, "fp", "t", [base]);
    expect(one.batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(one.batchId).not.toBe(two.batchId);
  });
});

describe("the line and the text of a batch", () => {
  const payload = batchPayloadOf(GENESIS, "fp", "t", [], "b9");

  it("the line is the batch with its signature as JSON, with no line break", () => {
    const line = lineOfBatch(payload, "SIG");
    expect(JSON.parse(line)).toEqual({ ...payload, signature: "SIG" });
    expect(line).not.toContain("\n");
  });

  it("the text a signer reads is the canonical payload and says nothing of a signature", () => {
    expect(textToSign(payload)).toBe(ledgerPayloadOf(payload));
    expect(textToSign(payload)).toBe(
      `{"batchId":"b9","entries":[],"registryGenesisHash":"${GENESIS}","signer":"fp","timestamp":"t"}`,
    );
  });
});

describe("groupChanges", () => {
  const changed = (
    itemId: string,
    before: Record<string, string>,
    parts: Record<string, string>,
    itemKind = "case",
  ): Waiting => ({ itemId, itemKind, state: ItemState.Stale, before, parts });

  it("800 items with the same change are one group with a count and the ids sorted", () => {
    const waiting = ["case:c", "case:a", "case:b"].map((id) =>
      changed(id, { prompt: "1" }, { prompt: "2" }),
    );
    expect(groupChanges(waiting)).toEqual([
      {
        kind: "changed: prompt",
        itemKind: "case",
        parts: ["prompt"],
        count: 3,
        itemIds: ["case:a", "case:b", "case:c"],
      },
    ]);
  });

  it("the same part between other digests is another change", () => {
    const groups = groupChanges([
      changed("case:a", { prompt: "1" }, { prompt: "2" }),
      changed("case:b", { prompt: "1" }, { prompt: "3" }),
    ]);
    expect(groups.map((one) => one.itemIds)).toEqual([["case:a"], ["case:b"]]);
  });

  it("the same change of another kind of item is another group", () => {
    const groups = groupChanges([
      changed("case:a", { prompt: "1" }, { prompt: "2" }, "case"),
      changed("judge:a", { prompt: "1" }, { prompt: "2" }, "judge"),
    ]);
    expect(groups.map((one) => one.itemKind)).toEqual(["case", "judge"]);
  });

  it("moves are the changed, added and removed parts together, sorted, named in the kind", () => {
    const [group] = groupChanges([
      changed("case:a", { alpha: "1", same: "1", zeta: "1" }, { same: "1", zeta: "2", beta: "1" }),
    ]);
    expect(group).toMatchObject({
      kind: "changed: alpha, beta, zeta",
      parts: ["alpha", "beta", "zeta"],
    });
  });

  it("a part added and a part removed are told apart by the digests they went between", () => {
    const groups = groupChanges([
      changed("case:a", {}, { x: "1" }),
      changed("case:b", { x: "1" }, {}),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.every((one) => one.kind === "changed: x")).toBe(true);
  });

  it("the same part going from other digests to one digest is another change; equal moves group", () => {
    expect(
      groupChanges([
        changed("case:a", { x: "1" }, { x: "9" }),
        changed("case:b", { x: "2" }, { x: "9" }),
      ]),
    ).toHaveLength(2);
    const groups = groupChanges([
      changed("case:a", { x: "1" }, { x: "2" }),
      changed("case:b", { x: "1" }, { x: "2" }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.count).toBe(2);
  });

  it("an item with no approval is new", () => {
    expect(
      groupChanges([
        { itemId: "case:z", itemKind: "case", state: ItemState.Draft },
        { itemId: "case:y", itemKind: "case", state: ItemState.Draft },
      ]),
    ).toEqual([
      {
        kind: "new: no approval yet",
        itemKind: "case",
        parts: ["(new)"],
        count: 2,
        itemIds: ["case:y", "case:z"],
      },
    ]);
  });

  it("an approved item that is gone is removed, not new", () => {
    expect(
      groupChanges([{ itemId: "case:z", itemKind: "case", state: ItemState.Orphaned }]),
    ).toEqual([
      {
        kind: "removed with no retirement record",
        itemKind: "case",
        parts: ["(removed)"],
        count: 1,
        itemIds: ["case:z"],
      },
    ]);
  });

  it("new, removed and unknown are three groups, whatever they share", () => {
    const groups = groupChanges([
      { itemId: "case:a", itemKind: "case", state: ItemState.Draft },
      { itemId: "case:b", itemKind: "case", state: ItemState.Orphaned },
      { itemId: "case:c", itemKind: "case", state: ItemState.Stale },
    ]);
    expect(groups.map((one) => one.parts).sort()).toEqual([
      ["(new)"],
      ["(removed)"],
      ["(unknown)"],
    ]);
  });

  it("new and removed of one kind are two groups", () => {
    const groups = groupChanges([
      { itemId: "case:a", itemKind: "case", state: ItemState.Draft },
      { itemId: "case:b", itemKind: "case", state: ItemState.Orphaned },
    ]);
    expect(groups.map((one) => one.parts)).toEqual([["(new)"], ["(removed)"]].sort());
    expect(groups).toHaveLength(2);
  });

  it("a stale item whose approved parts are not recorded is unknown, whichever of the two is missing", () => {
    const expected = (ids: string[]) => ({
      kind: "changed (the approved parts are not recorded)",
      itemKind: "case",
      parts: ["(unknown)"],
      count: ids.length,
      itemIds: ids,
    });
    expect(
      groupChanges([
        { itemId: "case:a", itemKind: "case", state: ItemState.Stale, parts: { a: "1" } },
      ]),
    ).toEqual([expected(["case:a"])]);
    expect(
      groupChanges([
        { itemId: "case:a", itemKind: "case", state: ItemState.Stale, before: { a: "1" } },
      ]),
    ).toEqual([expected(["case:a"])]);
    expect(groupChanges([{ itemId: "case:a", itemKind: "case", state: ItemState.Stale }])).toEqual([
      expected(["case:a"]),
    ]);
  });

  it("two unknowns with other current parts are two changes; with the same parts, one", () => {
    const stale = (itemId: string, parts: Record<string, string>): Waiting => ({
      itemId,
      itemKind: "case",
      state: ItemState.Stale,
      parts,
    });
    expect(groupChanges([stale("case:a", { x: "1" }), stale("case:b", { x: "2" })])).toHaveLength(
      2,
    );
    expect(groupChanges([stale("case:a", { x: "1" }), stale("case:b", { x: "1" })])).toHaveLength(
      1,
    );
  });

  it("the biggest group comes first; equal counts are ordered by the text of the kind", () => {
    const groups = groupChanges([
      changed("case:1", { b: "1" }, { b: "2" }),
      changed("case:2", { a: "1" }, { a: "2" }),
      changed("case:3", { c: "1" }, { c: "2" }),
      changed("case:4", { c: "1" }, { c: "2" }),
      changed("case:5", { c: "1" }, { c: "2" }),
    ]);
    expect(groups.map((one) => one.kind)).toEqual(["changed: c", "changed: a", "changed: b"]);
  });

  it("two groups of one count and kinds in both orders are ordered either way round", () => {
    const forward = groupChanges([
      changed("1", { a: "1" }, { a: "2" }),
      changed("2", { b: "1" }, { b: "2" }),
    ]);
    const backward = groupChanges([
      changed("2", { b: "1" }, { b: "2" }),
      changed("1", { a: "1" }, { a: "2" }),
    ]);
    expect(forward.map((one) => one.kind)).toEqual(["changed: a", "changed: b"]);
    expect(backward.map((one) => one.kind)).toEqual(["changed: a", "changed: b"]);
  });

  it("does not reorder the caller's waiting list", () => {
    const waiting = [
      changed("case:b", { a: "1" }, { a: "2" }),
      changed("case:a", { a: "1" }, { a: "2" }),
    ];
    groupChanges(waiting);
    expect(waiting.map((one) => one.itemId)).toEqual(["case:b", "case:a"]);
  });
});

describe("waitingOf", () => {
  const record = (
    itemKind: string,
    parts: Record<string, string> | undefined,
    timestamp: string,
  ): VerifiedRecord =>
    asFixture<VerifiedRecord>({
      entry: { recordId: "r-1", itemKind, ...(parts === undefined ? {} : { parts }) },
      batch: { timestamp },
    });
  const status = (itemId: string, state: ItemState, heads: VerifiedRecord[] = []): ItemStatus => ({
    itemId,
    state,
    heads,
  });

  it("only drafts, stale, orphaned and forked items wait", () => {
    const waiting = waitingOf(
      [
        status("a", ItemState.Draft),
        status("b", ItemState.Approved),
        status("c", ItemState.Stale),
        status("d", ItemState.Retired),
        status("e", ItemState.Orphaned),
        status("f", ItemState.Forked),
      ],
      new Map(),
    );
    expect(waiting.map((one) => one.itemId)).toEqual(["a", "c", "e", "f"]);
    expect(waiting.map((one) => one.state)).toEqual([
      ItemState.Draft,
      ItemState.Stale,
      ItemState.Orphaned,
      ItemState.Forked,
    ]);
  });

  it("an item that still exists takes its kind and parts from the surface and its past from the head", () => {
    const surfaces = new Map<string, SurfaceParts>([
      ["case:a", { kind: "case", parts: { p: "2" } }],
    ]);
    const [one] = waitingOf(
      [status("case:a", ItemState.Stale, [record("old-kind", { p: "1" }, "2026-02-01T00:00:00Z")])],
      surfaces,
    );
    expect(one).toStrictEqual({
      itemId: "case:a",
      itemKind: "case",
      state: ItemState.Stale,
      parts: { p: "2" },
      before: { p: "1" },
      since: "2026-02-01T00:00:00Z",
    });
  });

  it("an item that is gone keeps the kind of its head and has no current parts", () => {
    const [one] = waitingOf(
      [status("case:a", ItemState.Orphaned, [record("judge", { p: "1" }, "T")])],
      new Map(),
    );
    expect(one).toStrictEqual({
      itemId: "case:a",
      itemKind: "judge",
      state: ItemState.Orphaned,
      before: { p: "1" },
      since: "T",
    });
  });

  it("a head that never recorded its parts leaves `before` out", () => {
    const [one] = waitingOf(
      [status("case:a", ItemState.Stale, [record("case", undefined, "T")])],
      new Map([["case:a", { kind: "case", parts: { p: "1" } }]]),
    );
    expect(Object.keys(one ?? {}).sort()).toEqual([
      "itemId",
      "itemKind",
      "parts",
      "since",
      "state",
    ]);
  });

  it("a draft with no head and no surface is of an unknown kind, with nothing else", () => {
    expect(waitingOf([status("case:a", ItemState.Draft)], new Map())).toStrictEqual([
      { itemId: "case:a", itemKind: "unknown", state: ItemState.Draft },
    ]);
  });

  it("a draft that has a surface is of the surface's kind", () => {
    expect(
      waitingOf(
        [status("case:a", ItemState.Draft)],
        new Map([["case:a", { kind: "judge", parts: {} }]]),
      ),
    ).toStrictEqual([{ itemId: "case:a", itemKind: "judge", state: ItemState.Draft, parts: {} }]);
  });
});
