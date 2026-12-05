/**
 * #1467, ADR-0038: the pure parts of `gate check --pr` over the approvals — which items are sourced, which the
 * subset defers, what the project is now and what the ledger says of it — table by table, on ledgers made by hand.
 */
import { describe, expect, it } from "vitest";
import { ChangeKind, ItemState, type CurrentItem, type ItemStatus } from "@agboss/core/internal";
import type { VerifiedLedger } from "@agboss/core/internal";
import {
  currentSourcesOf,
  deferredItemsOf,
  incompleteProblemsOf,
  isSourcedItem,
  sourceStatusesOf,
  withoutWaivedOf,
} from "../../src/cli/check-approvals-source.js";
import type { StaticDigests } from "../../src/eval/source-digest/static-digests.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const digestsOf = (parts: {
  items?: Record<string, string>;
  dynamicSuites?: Record<string, string>;
  deferred?: Record<string, string[]>;
}): StaticDigests => ({
  items: new Map(Object.entries(parts.items ?? {})),
  dynamicSuites: new Map(Object.entries(parts.dynamicSuites ?? {})),
  deferred: new Map(Object.entries(parts.deferred ?? {})),
  problems: [],
});

/** A record of the ledger: the head of its item (replacing `previous`), signed over `sourceDigest`. */
const recordOf = (
  itemId: string,
  recordId: string,
  parts: {
    sourceDigest?: string;
    previous?: string[];
    surfaceHash?: string;
    revoked?: boolean;
  } = {},
) => ({
  entry: {
    recordId,
    itemId,
    previousRecordIds: parts.previous ?? [],
    changeKind: ChangeKind.Structural,
    surfaceHash: parts.surfaceHash ?? "surface",
    ...(parts.sourceDigest === undefined ? {} : { sourceDigest: parts.sourceDigest }),
  },
  batch: { batchId: "b" },
  signer: { status: parts.revoked === true ? "revoked" : "active" },
});

const ledgerOf = (...records: ReturnType<typeof recordOf>[]): VerifiedLedger =>
  asFixture<VerifiedLedger>({
    batches: [],
    findings: [],
    records: new Map(records.map((one) => [one.entry.recordId, one])),
  });

const statusOf = (
  itemId: string,
  state: ItemState,
  why?: ItemStatus["why"],
  digest: string | null = "signed",
): ItemStatus =>
  asFixture<ItemStatus>({
    itemId,
    state,
    ...(why === undefined ? {} : { why }),
    heads: digest === null ? [] : [recordOf(itemId, `r-${itemId}`, { sourceDigest: digest })],
  });

describe("an item a source digest is signed for", () => {
  it("is a case, a suite's policy or a judge, by the start of its id", () => {
    for (const id of ["case:s/a", "suite-policy:s", "judge:j", "case:", "judge:x/y"])
      expect(isSourcedItem(id), id).toBe(true);
    for (const id of [
      "intent-change:i",
      "baseline:s",
      "casex",
      "judge",
      "xcase:s/a",
      "suite-cases:s",
      "",
    ])
      expect(isSourcedItem(id), id).toBe(false);
  });
});

describe("the items the declarative subset defers", () => {
  it("are every item the digests defer, with its reasons; a suite whose cases are not written out names the cases the ledger knows", () => {
    const digests = digestsOf({
      deferred: {
        "suite-policy:s": ["computed policy", "reads a file"],
        "judge:j": ["calls a function"],
        "suite-cases:t": ["cases are spread"],
      },
    });

    expect(deferredItemsOf(digests, [])).toEqual([
      {
        itemId: "suite-policy:s",
        code: "eval.item-deferred",
        reason: "computed policy; reads a file",
      },
      { itemId: "judge:j", code: "eval.item-deferred", reason: "calls a function" },
      { itemId: "case:t/*", code: "eval.item-deferred", reason: "cases are spread" },
    ]);
    expect(deferredItemsOf(digestsOf({}), [])).toEqual([]);
  });

  it("put first the items whose approved source left the subset: the ones a reviewer must see, never also listed as deferred", () => {
    const digests = digestsOf({
      deferred: {
        "suite-policy:s": ["computed policy"],
        "suite-cases:t": ["cases are spread"],
        "suite-cases:u": ["other spread"],
        "judge:j": ["calls a function"],
      },
    });
    const statuses = [
      statusOf("suite-policy:s", ItemState.Stale, "source-changed"),
      statusOf("case:t/a", ItemState.Stale, "source-changed"),
      statusOf("case:t/b", ItemState.Stale, "source-changed"),
    ];

    expect(deferredItemsOf(digests, statuses)).toEqual([
      {
        itemId: "suite-policy:s",
        code: "eval.approved-source-left-subset",
        reason:
          "the approved source changed and is now outside the declarative subset: computed policy",
      },
      {
        itemId: "case:t/a",
        code: "eval.approved-source-left-subset",
        reason:
          "the approved source changed and is now outside the declarative subset: cases are spread",
      },
      {
        itemId: "case:t/b",
        code: "eval.approved-source-left-subset",
        reason:
          "the approved source changed and is now outside the declarative subset: cases are spread",
      },
      { itemId: "case:u/*", code: "eval.item-deferred", reason: "other spread" },
      { itemId: "judge:j", code: "eval.item-deferred", reason: "calls a function" },
    ]);
  });

  it("say every reason an item left the subset for, one after the other, in one reason", () => {
    const digests = digestsOf({ deferred: { "judge:j": ["calls a function", "reads a file"] } });

    expect(
      deferredItemsOf(digests, [statusOf("judge:j", ItemState.Stale, "source-changed")]),
    ).toEqual([
      {
        itemId: "judge:j",
        code: "eval.approved-source-left-subset",
        reason:
          "the approved source changed and is now outside the declarative subset: calls a function; reads a file",
      },
    ]);
  });

  it("tell the suite a case belongs to by its name as a whole: a suite named with more than one letter", () => {
    const digests = digestsOf({
      deferred: {
        "suite-cases:desk": ["cases are spread"],
        "suite-cases:dock": ["other spread"],
      },
    });

    const items = deferredItemsOf(digests, [
      statusOf("case:desk/a", ItemState.Stale, "source-changed"),
    ]);

    expect(items.map((one) => [one.itemId, one.code])).toEqual([
      ["case:desk/a", "eval.approved-source-left-subset"],
      ["case:dock/*", "eval.item-deferred"],
    ]);
  });

  it("do not include an item as having left the subset unless it is stale by its source, signed over one, and deferred", () => {
    const digests = digestsOf({
      deferred: { "judge:j": ["calls a function"], "judge:k": ["calls a function"] },
    });
    const notLeft = [
      statusOf("judge:j", ItemState.Approved, undefined),
      statusOf("judge:j", ItemState.Stale, "surface-changed"),
      statusOf("judge:j", ItemState.Stale, "signer-revoked"),
      statusOf("judge:j", ItemState.Stale),
      statusOf("judge:j", ItemState.Draft, "source-changed"),
      statusOf("judge:j", ItemState.Stale, "source-changed", null),
      asFixture<ItemStatus>({
        itemId: "judge:j",
        state: ItemState.Stale,
        why: "source-changed",
        heads: [{ entry: { recordId: "r" } }],
      }),
      statusOf("judge:other", ItemState.Stale, "source-changed"),
    ];

    for (const status of notLeft)
      expect(
        deferredItemsOf(digests, [status]).map((one) => one.code),
        JSON.stringify(status),
      ).toEqual(["eval.item-deferred", "eval.item-deferred"]);
  });
});

describe("what the analysis could not vouch for", () => {
  it("is a problem of the gate for each file, with what that means for the approvals", () => {
    expect(
      incompleteProblemsOf([
        { file: "a.ts", message: "a.ts reads a variable" },
        { file: ".", message: "the project has no tsconfig" },
      ]),
    ).toEqual([
      {
        file: "a.ts",
        code: "eval.source-digest-incomplete",
        message:
          "a.ts reads a variable: the source of its items cannot be read as data, so no approval of them can be checked without running the pull request's code",
      },
      {
        file: ".",
        code: "eval.source-digest-incomplete",
        message:
          "the project has no tsconfig: the source of its items cannot be read as data, so no approval of them can be checked without running the pull request's code",
      },
    ]);
    expect(incompleteProblemsOf([])).toEqual([]);
  });
});

describe("what the project is now, as far as it is written out", () => {
  it("is each item with a digest, and each case of the ledger whose suite's cases are not written out, with the suite's digest", () => {
    const digests = digestsOf({
      items: { "case:w/a": "da", "judge:j": "dj" },
      dynamicSuites: { dyn: "ds" },
    });
    const ledger = ledgerOf(
      recordOf("case:w/a", "r1", { sourceDigest: "da" }),
      recordOf("case:dyn/x", "r2", { sourceDigest: "ds" }),
      recordOf("case:dyn/y", "r3", { sourceDigest: "ds" }),
      recordOf("case:gone/z", "r4", { sourceDigest: "dz" }),
      recordOf("judge:dyn", "r5", { sourceDigest: "ds" }),
      recordOf("suite-policy:dyn", "r6", { sourceDigest: "ds" }),
    );

    const current: readonly CurrentItem[] = currentSourcesOf(digests, ledger);

    expect(current).toEqual([
      { itemId: "case:w/a", sourceDigest: "da" },
      { itemId: "judge:j", sourceDigest: "dj" },
      { itemId: "case:dyn/x", sourceDigest: "ds" },
      { itemId: "case:dyn/y", sourceDigest: "ds" },
    ]);
  });

  it("holds a case the ledger names to the suite's digest even when the suite is named like a judge or a policy", () => {
    const digests = digestsOf({ dynamicSuites: { "judge:dyn": "ds" } });
    const ledger = ledgerOf(recordOf("judge:dyn", "r1", { sourceDigest: "ds" }));

    expect(currentSourcesOf(digests, ledger)).toEqual([]);
  });
});

describe("the state of the sourced items, held to their source digest alone", () => {
  it("is derived from the source digest: an approved item whose surface hash is not asked for stays approved, a changed source is stale", () => {
    const digests = digestsOf({
      items: { "case:s/a": "same", "case:s/b": "new", "judge:j": "same" },
      dynamicSuites: {},
    });
    const ledger = ledgerOf(
      recordOf("case:s/a", "r1", { sourceDigest: "same", surfaceHash: "something" }),
      recordOf("case:s/b", "r2", { sourceDigest: "old" }),
      recordOf("judge:j", "r3", { sourceDigest: "same", revoked: true }),
    );

    const statuses = sourceStatusesOf(digests, ledger);

    expect(statuses.map((one) => [one.itemId, one.state, one.why])).toEqual([
      ["case:s/a", ItemState.Approved, undefined],
      ["case:s/b", ItemState.Stale, "source-changed"],
      ["judge:j", ItemState.Stale, "signer-revoked"],
    ]);
  });

  it("leaves out an item of another kind and a fork, which forkFindingsOf tells", () => {
    const digests = digestsOf({
      items: { "case:s/a": "d", "intent-change:i": "d", "baseline:s": "d", "case:s/f": "d" },
    });
    const ledger = ledgerOf(
      recordOf("case:s/a", "r1", { sourceDigest: "d" }),
      recordOf("intent-change:i", "r2", { sourceDigest: "d" }),
      recordOf("baseline:s", "r3", { sourceDigest: "d" }),
      recordOf("case:s/f", "r4", { sourceDigest: "d" }),
      recordOf("case:s/f", "r5", { sourceDigest: "d" }),
      recordOf("case:s/orphan", "r6", { sourceDigest: "d" }),
    );

    expect(sourceStatusesOf(digests, ledger).map((one) => [one.itemId, one.state])).toEqual([
      ["case:s/a", ItemState.Approved],
      ["case:s/orphan", ItemState.Orphaned],
    ]);
  });
});

describe("what deferral waives", () => {
  it("is the stale-by-source finding of an item outside the subset, and nothing else", () => {
    const digests = digestsOf({ deferred: { "judge:j": ["calls a function"] } });
    const waived = statusOf("judge:j", ItemState.Stale, "source-changed");
    const kept = [
      statusOf("judge:k", ItemState.Stale, "source-changed"),
      statusOf("judge:j", ItemState.Stale, "surface-changed"),
      statusOf("judge:j", ItemState.Stale, "signer-revoked"),
      statusOf("judge:j", ItemState.Orphaned),
      statusOf("judge:j", ItemState.Draft),
      statusOf("judge:j", ItemState.Approved),
      statusOf("judge:j", ItemState.Retired),
      statusOf("judge:j", ItemState.Stale),
    ];

    expect(withoutWaivedOf(digests, [waived, ...kept])).toEqual(kept);
    expect(withoutWaivedOf(digests, [])).toEqual([]);
  });

  it("covers the cases of a suite whose cases are not written out", () => {
    const digests = digestsOf({ deferred: { "suite-cases:t": ["spread"] } });
    const status = statusOf("case:t/a", ItemState.Stale, "source-changed");

    expect(withoutWaivedOf(digests, [status])).toEqual([]);
  });
});
