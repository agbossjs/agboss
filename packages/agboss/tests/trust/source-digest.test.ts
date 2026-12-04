/**
 * #1467, ADR-0038 — the second signed hash. A `case`, a `suite-policy` and a `judge` are signed over their surface hash AND the
 * digest of their TypeScript source, so the gate of a pull request, which runs none of its code, can tell one changed. Both are in
 * the signature and in the record id; an approval is held to both; a gate that computes only the source digest compares only that.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import { canonicalJson, sha256Hex } from "../../src/trust/canonical.js";
import { batchPayloadOf, groupChanges, waitingOf } from "../../src/trust/batch.js";
import {
  ChangeKind,
  LedgerCode,
  ledgerPayloadOf,
  recordIdOf,
  type VerifiedLedger,
  type VerifiedRecord,
} from "../../src/trust/ledger.js";
import { verifyLedger } from "../../src/trust/ledger-verify.js";
import {
  ItemState,
  deriveStates,
  findingsOfStatuses,
  forkFindingsOf,
} from "../../src/trust/ledger-state.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import { TestLedger, TestRegistry, hardwareSigner, itemOf, must } from "./support.js";

const hashOf = (letter: string): string => letter.repeat(64);

const base = {
  itemId: "case:desk/refund",
  surfaceHash: hashOf("a"),
  previousRecordIds: [] as string[],
  changeKind: ChangeKind.Structural,
};

describe("the record id covers the source digest", () => {
  const idOf = (extra: object): string =>
    `r-${sha256Hex(canonicalJson({ batchId: "b-1", itemId: base.itemId, surfaceHash: base.surfaceHash, ...extra, previousRecordIds: [], changeKind: base.changeKind })).slice(0, 32)}`;

  it("is the hash of the canonical text of the batch, the item, both hashes, the predecessors and the kind", () => {
    expect(recordIdOf("b-1", base)).toBe(idOf({}));
    expect(recordIdOf("b-1", { ...base, sourceDigest: hashOf("1") })).toBe(
      idOf({ sourceDigest: hashOf("1") }),
    );
  });

  it("another source digest is another id, and none is the id the record had before there was one", () => {
    const none = recordIdOf("b-1", base);
    const one = recordIdOf("b-1", { ...base, sourceDigest: hashOf("1") });
    const other = recordIdOf("b-1", { ...base, sourceDigest: hashOf("2") });
    expect(new Set([none, one, other]).size).toBe(3);
    expect(recordIdOf("b-1", { ...base, sourceDigest: undefined })).toBe(none);
    expect(none).toBe(recordIdOf("b-1", base));
  });
});

describe("batchPayloadOf and the signature", () => {
  const item = (sourceDigest?: string) =>
    itemOf("case:desk/refund", hashOf("a"), [], sourceDigest === undefined ? {} : { sourceDigest });

  it("the entry carries the source digest, in the signed text and in its id", () => {
    const payload = batchPayloadOf("g", "fp", "2026-01-01T00:00:00Z", [item(hashOf("1"))], "b-1");
    const entry = must(payload.entries[0]);
    expect(entry.sourceDigest).toBe(hashOf("1"));
    expect(entry.recordId).toBe(recordIdOf("b-1", entry));
    expect(ledgerPayloadOf(payload)).toContain(`"sourceDigest":"${hashOf("1")}"`);
  });

  it("a case's cohorts are in the entry when the item has them, and no key when it has none", () => {
    const some = must(
      batchPayloadOf(
        "g",
        "fp",
        "2026-01-01T00:00:00Z",
        [itemOf("case:desk/refund", hashOf("a"), [], { cohorts: ["tag:refund"] })],
        "b-1",
      ).entries[0],
    );
    expect(some.cohorts).toStrictEqual(["tag:refund"]);
    expect(
      "cohorts" in
        must(batchPayloadOf("g", "fp", "2026-01-01T00:00:00Z", [item()], "b-1").entries[0]),
    ).toBe(false);
  });

  it("an item with none has no field, so the kinds that are data already are signed as they were", () => {
    const entry = must(
      batchPayloadOf("g", "fp", "2026-01-01T00:00:00Z", [item()], "b-1").entries[0],
    );
    expect("sourceDigest" in entry).toBe(false);
  });
});

describe("a ledger whose source digest was edited does not verify", () => {
  const alice = hardwareSigner("alice");
  const registry = new TestRegistry(alice);
  const open = verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "hardware");

  it("rewriting it in a signed line breaks the signature and the record id", () => {
    const ledger = new TestLedger(registry);
    ledger.sign(alice, [
      itemOf("case:desk/refund", hashOf("a"), [], { sourceDigest: hashOf("1") }),
    ]);
    const forged = ledger.text.replace(hashOf("1"), hashOf("2"));
    const verified = verifyLedger(forged, open, "hardware");
    expect(verified.records.size).toBe(0);
    expect(verified.findings.map((one) => one.code)).toStrictEqual([LedgerCode.SignatureInvalid]);
  });

  it("dropping it breaks the signature too: a stale-by-design record cannot be made approved", () => {
    const ledger = new TestLedger(registry);
    ledger.sign(alice, [
      itemOf("case:desk/refund", hashOf("a"), [], { sourceDigest: hashOf("1") }),
    ]);
    const forged = ledger.text.replace(`"sourceDigest":"${hashOf("1")}",`, "");
    expect(verifyLedger(forged, open, "hardware").records.size).toBe(0);
  });

  it("a signed line verifies and keeps the digest on its record", () => {
    const ledger = new TestLedger(registry);
    ledger.sign(alice, [
      itemOf("case:desk/refund", hashOf("a"), [], { sourceDigest: hashOf("1") }),
    ]);
    const verified = verifyLedger(ledger.text, open, "hardware");
    expect([...verified.records.values()].map((one) => one.entry.sourceDigest)).toStrictEqual([
      hashOf("1"),
    ]);
  });
});

function record(
  itemId: string,
  recordId: string,
  options: {
    previous?: string[];
    kind?: ChangeKind;
    hash?: string;
    sourceDigest?: string;
  } = {},
): VerifiedRecord {
  return asFixture<VerifiedRecord>({
    entry: {
      recordId,
      itemId,
      itemKind: itemId.split(":")[0],
      surfaceHash: options.hash ?? hashOf("a"),
      ...(options.sourceDigest === undefined ? {} : { sourceDigest: options.sourceDigest }),
      previousRecordIds: options.previous ?? [],
      changeKind: options.kind ?? ChangeKind.Structural,
    },
    batch: { batchId: `b-${recordId}`, timestamp: "T" },
    signer: { id: "alice", status: "active" },
  });
}

const ledgerOf = (...records: VerifiedRecord[]): VerifiedLedger => ({
  batches: [],
  records: new Map(records.map((one) => [one.entry.recordId, one])),
  findings: [],
});

describe("deriveStates holds an item to both hashes", () => {
  const signed = ledgerOf(record("case:a", "r-1", { sourceDigest: hashOf("1") }));
  const stateOf = (
    current: { hash?: string; sourceDigest?: string },
    options?: Parameters<typeof deriveStates>[2],
  ) => must(deriveStates(signed, [{ itemId: "case:a", ...current }], options)[0]);

  it("is approved when both match, and says the surface it was approved over", () => {
    const status = stateOf({ hash: hashOf("a"), sourceDigest: hashOf("1") });
    expect(status.state).toBe(ItemState.Approved);
    expect(status.current).toBe(hashOf("a"));
    expect(status.why).toBeUndefined();
  });

  it("is stale for a source that moved with the surface the same, and says why", () => {
    const status = stateOf({ hash: hashOf("a"), sourceDigest: hashOf("2") });
    expect(status.state).toBe(ItemState.Stale);
    expect(status.why).toBe("source-changed");
    const [finding] = findingsOfStatuses([status], { hasBaseline: true });
    expect(finding?.message).toBe(
      "[eval.approval-stale] case:a changed since record r-1 approved it (its source code changed): it holds the gate until it is signed again",
    );
  });

  it("is stale for a surface that moved with the source the same, as before", () => {
    const status = stateOf({ hash: hashOf("b"), sourceDigest: hashOf("1") });
    expect(status.state).toBe(ItemState.Stale);
    expect(status.why).toBe("surface-changed");
  });

  it("is stale when the surface moved and the source did too: the surface is what is told", () => {
    expect(stateOf({ hash: hashOf("b"), sourceDigest: hashOf("2") }).why).toBe("surface-changed");
  });

  it("is stale when the analyzer has no digest for it now, and when the record has none", () => {
    expect(stateOf({ hash: hashOf("a") }).why).toBe("source-changed");
    const legacy = ledgerOf(record("case:a", "r-1"));
    const status = must(
      deriveStates(legacy, [{ itemId: "case:a", hash: hashOf("a"), sourceDigest: hashOf("1") }])[0],
    );
    expect(status.state).toBe(ItemState.Stale);
    expect(status.why).toBe("source-changed");
  });

  it("a kind with no source digest is approved with none on either side", () => {
    const policy = ledgerOf(record("project-policy", "r-9"));
    expect(
      must(deriveStates(policy, [{ itemId: "project-policy", hash: hashOf("a") }])[0]).state,
    ).toBe(ItemState.Approved);
  });

  it("with `compare: source` the surface is not asked: only the digest is compared, and no surface is reported", () => {
    const only = { compare: "source" } as const;
    const same = stateOf({ sourceDigest: hashOf("1") }, only);
    expect(same.state).toBe(ItemState.Approved);
    expect("current" in same).toBe(false);
    // a different surface hash given is not looked at either
    expect(stateOf({ hash: hashOf("z"), sourceDigest: hashOf("1") }, only).state).toBe(
      ItemState.Approved,
    );
    const moved = stateOf({ sourceDigest: hashOf("2") }, only);
    expect(moved.state).toBe(ItemState.Stale);
    expect(moved.why).toBe("source-changed");
  });

  it("with the default and no surface hash, the item is stale: nothing was computed, nothing is approved", () => {
    expect(stateOf({ sourceDigest: hashOf("1") }).why).toBe("surface-changed");
  });

  it("an item that is gone is orphaned, a retired one is retired, in both modes", () => {
    const retired = ledgerOf(
      record("case:a", "r-1", { sourceDigest: hashOf("1") }),
      record("case:a", "r-2", { previous: ["r-1"], kind: ChangeKind.Retire }),
    );
    for (const compare of ["both", "source"] as const) {
      expect(deriveStates(signed, [], { compare }).map((one) => one.state)).toStrictEqual([
        ItemState.Orphaned,
      ]);
      expect(deriveStates(retired, [], { compare }).map((one) => one.state)).toStrictEqual([
        ItemState.Retired,
      ]);
    }
  });
});

describe("forkFindingsOf", () => {
  it("names every item with two heads, a baseline's waivers included, in ledger order; nothing for a single head", () => {
    const ledger = ledgerOf(
      record("case:b", "r-1"),
      record("case:b", "r-2"),
      record("baseline:desk-eval-suite", "r-3", { kind: ChangeKind.Waiver }),
      record("baseline:desk-eval-suite", "r-4", { kind: ChangeKind.Waiver }),
      record("case:a", "r-5"),
    );
    const found = forkFindingsOf(ledger.records);
    expect(found.map((one) => [one.code, one.itemId, one.severity])).toStrictEqual([
      [LedgerCode.Forked, "case:b", "error"],
      [LedgerCode.Forked, "baseline:desk-eval-suite", "error"],
    ]);
    expect(found[0]?.message).toBe(
      "[eval.approval-forked] case:b has 2 approval heads (r-1, r-2): one signature over its current surface that names both closes it",
    );
    expect(forkFindingsOf(new Map())).toStrictEqual([]);
  });
});

describe("what a reviewer reads when only the source moved", () => {
  it("is one change, 'source code', with the count of items", () => {
    const waiting = waitingOf(
      [
        {
          itemId: "case:a",
          state: ItemState.Stale,
          current: hashOf("a"),
          heads: [
            asFixture<VerifiedRecord>({
              ...record("case:a", "r-1", { sourceDigest: hashOf("1") }),
              entry: { ...record("case:a", "r-1").entry, parts: { turns: "x" } },
            }),
          ],
          why: "source-changed",
        },
        {
          itemId: "case:b",
          state: ItemState.Stale,
          current: hashOf("a"),
          heads: [
            asFixture<VerifiedRecord>({
              ...record("case:b", "r-2"),
              entry: { ...record("case:b", "r-2").entry, parts: { turns: "x" } },
            }),
          ],
          why: "source-changed",
        },
      ],
      new Map([
        ["case:a", { kind: "case", parts: { turns: "x" } }],
        ["case:b", { kind: "case", parts: { turns: "x" } }],
      ]),
    );
    expect(groupChanges(waiting).map((one) => [one.kind, one.parts, one.count])).toStrictEqual([
      ["changed: source code", ["(source)"], 2],
    ]);
  });
});

describe("a source-only change is a group of its own", () => {
  it("is not the group of an item whose approved parts are not recorded", () => {
    const parts = { turns: "x" };
    const groups = groupChanges([
      { itemId: "case:a", itemKind: "case", state: ItemState.Stale, parts, before: parts },
      { itemId: "case:b", itemKind: "case", state: ItemState.Stale },
    ]);
    expect(groups.map((one) => [one.kind, one.itemIds])).toStrictEqual([
      ["changed (the approved parts are not recorded)", ["case:b"]],
      ["changed: source code", ["case:a"]],
    ]);
  });
});
