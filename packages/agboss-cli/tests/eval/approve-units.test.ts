/**
 * #1449, #1467: what a signature records of each item, how a retirement is written, and what asks for an intent change — the
 * rules of `eval approve` and `eval deprecate` that decide before a key is touched. The core's judgements of a move and of a
 * scope are given, so the rules of the CLI are read on their own.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeKind, ItemState, SurfaceKind } from "@agboss/core/internal";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    semanticMovesOf: vi.fn(),
    intentMissOf: vi.fn(),
    scopeProblemsOf: vi.fn(),
    isIntentGuarded: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  semanticMovesOf: lazy("semanticMovesOf"),
  intentMissOf: lazy("intentMissOf"),
  scopeProblemsOf: lazy("scopeProblemsOf"),
  isIntentGuarded: lazy("isIntentGuarded"),
}));

const { itemsToSign, retirement } = await import("../../src/eval/approve-items.js");
const {
  approvedIntentOf,
  baseCohortsOf,
  intentRequiredMessage,
  isInvariantItem,
  requireCovered,
  requireIntentFits,
  semanticItemsOf,
} = await import("../../src/eval/approve-intent.js");

type Surface =
  Parameters<typeof itemsToSign>[0]["surfaces"] extends ReadonlyMap<string, infer S> ? S : never;
type Head = Parameters<typeof baseCohortsOf>[0][number];
type Status = Parameters<typeof itemsToSign>[1][number];
type Analysis = Parameters<typeof approvedIntentOf>[1];

const surfaceOf = (
  itemId: string,
  kind: SurfaceKind,
  parts: Record<string, string> = { p: "1" },
  extra: object = {},
): Surface =>
  asFixture<Surface>({
    itemId,
    kind,
    hash: `hash-${itemId}`,
    parts,
    sourceDigest: `digest-${itemId}`,
    ...extra,
  });
const headOf = (entry: Record<string, unknown> = {}): Head =>
  asFixture<Head>({
    entry: {
      recordId: "r",
      changeKind: ChangeKind.Calibration,
      itemKind: "case",
      surfaceHash: "old-hash",
      ...entry,
    },
  });
const statusOf = (itemId: string, state: ItemState, heads: Head[] = [headOf()]): Status =>
  asFixture<Status>({ itemId, state, heads });

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.isIntentGuarded.mockReturnValue(true);
  mocks.scopeProblemsOf.mockReturnValue([]);
});

describe("the entries of a signature", () => {
  const found = (surfaces: Surface[], cohorts: Record<string, string[]> = {}) => ({
    surfaces: new Map(surfaces.map((one) => [one.itemId, one])),
    cohorts: new Map(Object.entries(cohorts)),
    sourceProblems: [],
  });
  const how = (parts: Partial<Parameters<typeof itemsToSign>[2]> = {}) => ({
    kind: ChangeKind.Calibration,
    reason: "because",
    semanticIds: new Set<string>(),
    intentChangeId: undefined,
    ...parts,
  });

  it("is, for each chosen item, its current surface and source digest, the heads it replaces, the kind asked for and the reason", () => {
    const item = surfaceOf("case:s/a", SurfaceKind.Judge);
    const status = statusOf("case:s/a", ItemState.Stale);

    expect(itemsToSign(found([item]), [status], how())).toEqual([
      {
        itemId: "case:s/a",
        itemKind: "judge",
        surfaceHash: "hash-case:s/a",
        sourceDigest: "digest-case:s/a",
        parts: { p: "1" },
        previous: status.heads,
        changeKind: ChangeKind.Calibration,
        reason: "because",
      },
    ]);
  });

  it("names no reason where none was given, and leaves out an item the project no longer has a surface for", () => {
    const out = itemsToSign(
      found([surfaceOf("case:s/a", SurfaceKind.Case)]),
      [statusOf("case:s/a", ItemState.Stale), statusOf("case:s/gone", ItemState.Orphaned)],
      how({ reason: undefined }),
    );

    expect(out.map((one) => one.itemId)).toEqual(["case:s/a"]);
    expect("reason" in (out[0] ?? {})).toBe(false);
  });

  it("records the cohorts of a case, and that it guards an invariant when one of them says so", () => {
    const surfaces = [
      surfaceOf("case:s/plain", SurfaceKind.Case),
      surfaceOf("case:s/safe", SurfaceKind.Case),
      surfaceOf("case:s/none", SurfaceKind.Case),
      surfaceOf("judge:j", SurfaceKind.Judge),
    ];

    const out = itemsToSign(
      found(surfaces, {
        "case:s/plain": ["region:eu"],
        "case:s/safe": ["region:eu", "security"],
        "judge:j": ["region:eu"],
      }),
      surfaces.map((one) => statusOf(one.itemId, ItemState.Stale)),
      how(),
    );

    const byId = Object.fromEntries(out.map((one) => [one.itemId, one]));
    expect(byId["case:s/plain"]).toMatchObject({ cohorts: ["region:eu"] });
    expect("isInvariant" in (byId["case:s/plain"] ?? {})).toBe(false);
    expect(byId["case:s/safe"]).toMatchObject({
      cohorts: ["region:eu", "security"],
      isInvariant: true,
    });
    expect("cohorts" in (byId["case:s/none"] ?? {})).toBe(false);
    expect("cohorts" in (byId["judge:j"] ?? {})).toBe(false);
  });

  it("signs as a semantic change, under the intent change, the items that change what is right; the others as asked", () => {
    const surfaces = [
      surfaceOf("case:s/a", SurfaceKind.Case),
      surfaceOf("case:s/b", SurfaceKind.Case),
    ];
    const statuses = surfaces.map((one) => statusOf(one.itemId, ItemState.Stale));

    const under = itemsToSign(
      found(surfaces),
      statuses,
      how({ semanticIds: new Set(["case:s/a"]), intentChangeId: "intent-change:w/i" }),
    );
    const withoutIntent = itemsToSign(
      found(surfaces),
      statuses,
      how({ semanticIds: new Set(["case:s/a"]) }),
    );

    expect(under.map((one) => [one.changeKind, one.intentChangeId])).toEqual([
      [ChangeKind.Semantic, "intent-change:w/i"],
      [ChangeKind.Calibration, undefined],
    ]);
    expect("intentChangeId" in (under[1] ?? {})).toBe(false);
    expect(withoutIntent.map((one) => one.changeKind)).toEqual([
      ChangeKind.Calibration,
      ChangeKind.Calibration,
    ]);
  });
});

describe("the retirement of an item", () => {
  const retire = (
    heads: Head[],
    options: {
      surface?: Surface;
      id?: string;
      intent?: string | undefined;
      kind?: ChangeKind;
    } = {},
  ) =>
    retirement(
      options.id ?? "case:s/a",
      new Map([["case:s/a", heads]]),
      new Map(options.surface === undefined ? [] : [[options.surface.itemId, options.surface]]),
      "no longer needed",
      options.intent,
      options.kind ?? ChangeKind.Retire,
    );

  it("is refused for an item with no approval to retire", () => {
    const error = (() => {
      try {
        retire([], { id: "case:s/none" });
      } catch (caught) {
        return caught as CliError;
      }
      return undefined;
    })();

    expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
    expect(error?.message).toBe(
      "case:s/none has no approval to retire — see agboss help eval deprecate",
    );
    expect(() => retire([])).toThrow("case:s/a has no approval to retire");
  });

  it("names the heads it replaces, the surface the item last had, the kind and the reason", () => {
    const heads = [headOf({ recordId: "r1", itemKind: "case", surfaceHash: "old" })];

    expect(retire(heads, { surface: surfaceOf("case:s/a", SurfaceKind.Judge) })).toEqual({
      itemId: "case:s/a",
      itemKind: "judge",
      surfaceHash: "hash-case:s/a",
      previous: heads,
      changeKind: ChangeKind.Retire,
      reason: "no longer needed",
    });
  });

  it("falls back on what the approval recorded where the item is gone from the project", () => {
    const out = retire([headOf({ itemKind: "case", surfaceHash: "old" })]);

    expect([out.itemKind, out.surfaceHash]).toEqual(["case", "old"]);
  });

  it("names the intent change a case or a suite's policy is retired under, and no field where there is none", () => {
    const heads = [headOf()];

    expect(retire(heads, { intent: "intent-change:w/i" })).toMatchObject({
      intentChangeId: "intent-change:w/i",
    });
    expect("intentChangeId" in retire(heads)).toBe(false);
  });

  it("carries the cohorts the live approvals had, and that an invariant is guarded, but never of a retirement it replaces", () => {
    const live = headOf({ cohorts: ["region:eu"], isInvariant: true });
    const retired = headOf({
      changeKind: ChangeKind.Retire,
      cohorts: ["region:us"],
      isInvariant: false,
    });

    const out = retire([live, retired]);

    expect(out).toMatchObject({ cohorts: ["region:eu"], isInvariant: true });
    const plain = retire([headOf()]);
    expect("cohorts" in plain).toBe(false);
    expect("isInvariant" in plain).toBe(false);
    expect("cohorts" in retire([retired])).toBe(false);
    expect("isInvariant" in retire([retired])).toBe(false);
  });
});

describe("the cohorts an item had when it was approved", () => {
  it("are those of its heads, each once; every case (*) for a head that recorded none", () => {
    expect(
      baseCohortsOf([headOf({ cohorts: ["a", "b"] }), headOf({ cohorts: ["b", "c"] })]),
    ).toEqual(["a", "b", "c"]);
    expect(baseCohortsOf([headOf({ cohorts: ["a"] }), headOf()])).toEqual(["a", "*"]);
    expect(baseCohortsOf([headOf(), headOf()])).toEqual(["*"]);
    expect(baseCohortsOf([])).toEqual([]);
  });

  it("guard an invariant where a head says it did, or the cohorts the item has now say so", () => {
    expect(isInvariantItem([headOf({ isInvariant: true })], undefined)).toBe(true);
    expect(isInvariantItem([headOf({ isInvariant: false })], ["region:eu"])).toBe(false);
    expect(isInvariantItem([headOf()], undefined)).toBe(false);
    expect(isInvariantItem([headOf()], ["region:eu", "security"])).toBe(true);
    expect(isInvariantItem([headOf()], ["tag:security"])).toBe(true);
    expect(isInvariantItem([], ["invariant"])).toBe(true);
    expect(isInvariantItem([headOf({ isInvariant: true }), headOf()], [])).toBe(true);
    expect(isInvariantItem([], [])).toBe(false);
  });
});

describe("the chosen items whose signature would change what is right", () => {
  const surfaces = new Map([
    ["case:s/a", surfaceOf("case:s/a", SurfaceKind.Case, { p: "now" })],
    ["case:s/b", surfaceOf("case:s/b", SurfaceKind.Case)],
    ["judge:j", surfaceOf("judge:j", SurfaceKind.Judge)],
  ]);
  const heads = [headOf({ parts: { p: "old" }, cohorts: ["region:eu"] })];

  it("are the stale or forked guarded items whose semantic parts moved, with what moved, their base cohorts and whether they guard an invariant", () => {
    mocks.semanticMovesOf.mockReturnValue(["expect"]);

    const out = semanticItemsOf(
      [statusOf("case:s/a", ItemState.Stale, heads), statusOf("case:s/b", ItemState.Forked, heads)],
      surfaces,
      new Map([["case:s/b", ["security"]]]),
    );

    expect(out).toEqual([
      { itemId: "case:s/a", moves: ["expect"], baseCohorts: ["region:eu"], invariant: false },
      { itemId: "case:s/b", moves: ["expect"], baseCohorts: ["region:eu"], invariant: true },
    ]);
    expect(mocks.semanticMovesOf).toHaveBeenCalledWith("case", { p: "old" }, { p: "now" });
  });

  it("are not those in another state, with no live approval, with no surface now, or of a kind no intent guards", () => {
    mocks.semanticMovesOf.mockReturnValue(["expect"]);
    const retired = headOf({ changeKind: ChangeKind.Retire });
    const chosen = [
      statusOf("case:s/a", ItemState.Approved, heads),
      statusOf("case:s/a", ItemState.Draft, heads),
      statusOf("case:s/a", ItemState.Orphaned, heads),
      statusOf("case:s/a", ItemState.Stale, []),
      statusOf("case:s/a", ItemState.Stale, [retired]),
      statusOf("case:s/gone", ItemState.Stale, heads),
    ];

    expect(semanticItemsOf(chosen, surfaces, new Map())).toEqual([]);
    mocks.isIntentGuarded.mockReturnValue(false);
    expect(
      semanticItemsOf([statusOf("judge:j", ItemState.Stale, heads)], surfaces, new Map()),
    ).toEqual([]);
    expect(mocks.isIntentGuarded).toHaveBeenCalledWith("judge");
  });

  it("are not those whose semantic parts did not move; one whose earlier approval recorded no parts is one, with no moves named", () => {
    mocks.semanticMovesOf.mockReturnValue([]);
    expect(
      semanticItemsOf([statusOf("case:s/a", ItemState.Stale, heads)], surfaces, new Map()),
    ).toEqual([]);

    mocks.semanticMovesOf.mockReturnValue(undefined);
    expect(
      semanticItemsOf([statusOf("case:s/a", ItemState.Stale, heads)], surfaces, new Map()),
    ).toEqual([
      { itemId: "case:s/a", moves: undefined, baseCohorts: ["region:eu"], invariant: false },
    ]);
  });

  it("join the moves of every live head, and none at all when one head recorded no parts", () => {
    const two = [
      headOf({ recordId: "r1", parts: { p: "x" } }),
      headOf({ recordId: "r2", parts: { p: "y" } }),
    ];
    mocks.semanticMovesOf.mockReturnValueOnce(["a"]).mockReturnValueOnce(["b", "c"]);

    expect(
      semanticItemsOf([statusOf("case:s/a", ItemState.Forked, two)], surfaces, new Map())[0]?.moves,
    ).toEqual(["a", "b", "c"]);

    mocks.semanticMovesOf.mockReturnValueOnce(["a"]).mockReturnValueOnce(undefined);
    expect(
      semanticItemsOf([statusOf("case:s/a", ItemState.Forked, two)], surfaces, new Map())[0]?.moves,
    ).toBeUndefined();

    mocks.semanticMovesOf.mockReturnValueOnce(undefined).mockReturnValueOnce(["b"]);
    expect(
      semanticItemsOf([statusOf("case:s/a", ItemState.Forked, two)], surfaces, new Map())[0]?.moves,
    ).toBeUndefined();
  });

  it("leave out a retirement among the heads when the moves are read", () => {
    mocks.semanticMovesOf.mockReturnValue(["x"]);
    const live = headOf({ recordId: "live", parts: { p: "live" } });
    const retired = headOf({
      recordId: "gone",
      changeKind: ChangeKind.Retire,
      parts: { p: "gone" },
    });

    const out = semanticItemsOf(
      [statusOf("case:s/a", ItemState.Forked, [live, retired])],
      surfaces,
      new Map(),
    );

    expect(mocks.semanticMovesOf).toHaveBeenCalledTimes(1);
    expect(out[0]?.moves).toEqual(["x"]);
  });
});

describe("the approved intent change --intent names", () => {
  const contextOf = (values: OptionValues): CommandContext =>
    asFixture<CommandContext>({ command: "eval approve", values });
  const current = { intent: { workflow: "w", scope: { cohorts: ["region:eu"] } }, hash: "h" };
  const found = (
    state: ItemState | undefined,
    files: Record<string, unknown> = { "intent-change:w/i": current },
    ledger?: unknown,
  ) =>
    asFixture<Analysis>({
      intentFiles: { intents: new Map(Object.entries(files)) },
      statuses: state === undefined ? [] : [{ itemId: "intent-change:w/i", state }],
      trust: { ledger },
    });
  const refusal = (run: () => unknown): CliError => {
    try {
      run();
    } catch (caught) {
      return caught as CliError;
    }
    throw new Error("expected a refusal");
  };

  it("is none where --intent was not given", () => {
    expect(
      approvedIntentOf(contextOf({}), found(ItemState.Approved), "eval approve"),
    ).toBeUndefined();
    expect(
      approvedIntentOf(contextOf({ intent: true }), found(ItemState.Approved), "eval approve"),
    ).toBeUndefined();
  });

  it("is the one whose file is there and whose approval is in force, named as <workflow>/<id> or with the prefix", () => {
    for (const given of ["w/i", "intent-change:w/i"])
      expect(
        approvedIntentOf(contextOf({ intent: given }), found(ItemState.Approved), "eval approve"),
      ).toEqual({
        itemId: "intent-change:w/i",
        current,
      });
  });

  it("is refused where there is no file for it, naming where it would be", () => {
    for (const given of ["w/x", "intent-change:w/x"]) {
      const error = refusal(() =>
        approvedIntentOf(contextOf({ intent: given }), found(ItemState.Approved), "eval deprecate"),
      );

      expect([error.kind, error.code]).toEqual(["usage", "usage.option-value"]);
      expect(error.message).toBe(
        `--intent ${given}: no intent change file eval-suites/intent-changes/w/x.intent.yaml — see agboss help eval deprecate`,
      );
    }
  });

  it("is refused where it is a draft, stale or unknown to the ledger: it is not a ground to sign under", () => {
    for (const [state, named] of [
      [ItemState.Draft, "draft"],
      [ItemState.Stale, "stale"],
      [undefined, "unknown"],
    ] as const) {
      const error = refusal(() =>
        approvedIntentOf(contextOf({ intent: "w/i" }), found(state), "eval deprecate"),
      );

      expect([error.kind, error.code]).toEqual(["usage", "eval.intent-not-approved"]);
      expect(error.message).toBe(
        `agboss eval deprecate: intent-change:w/i is ${named}, not approved: an intent change is a draft until an approver signs it (agboss eval approve --item intent-change:w/i) — a change made under it can only be signed after`,
      );
    }
  });

  describe("the clock (#1590)", () => {
    const signedAt = (batchId: string, timestamp: string, more: Record<string, unknown> = {}) => ({
      entry: { itemId: "intent-change:w/i", changeKind: "calibration", surfaceHash: "h", ...more },
      batch: { batchId, timestamp },
      signer: { status: "active" },
    });
    const ledgerOf = (...records: ReturnType<typeof signedAt>[]) => ({
      batches: records.map((one) => ({ batchId: one.batch.batchId })),
      records: new Map(records.map((one, at) => [`r${String(at)}`, one])),
    });
    const sign = (now: string, ledger: unknown, command = "eval approve") =>
      approvedIntentOf(
        contextOf({ intent: "w/i" }),
        found(ItemState.Approved, undefined, ledger),
        command,
        new Date(now),
      );

    it("AC4: refuses signing when local clock precedes intent, naming both times, whichever command signs", () => {
      const ledger = ledgerOf(signedAt("b1", "2026-12-14T15:05:00.000Z"));
      for (const command of ["eval approve", "eval deprecate"]) {
        const error = refusal(() => sign("2026-12-14T15:00:00.000Z", ledger, command));

        expect([error.kind, error.code]).toEqual(["usage", "eval.intent-after-record"]);
        expect(error.message).toContain(`agboss ${command}: cannot sign under intent-change:w/i`);
        expect(error.message).toContain("signed at 2026-12-14T15:05:00.000Z");
        expect(error.message).toContain("clock is earlier (2026-12-14T15:00:00.000Z)");
      }
    });

    it("signs at the instant the intent was signed or later; a ledger with no record of it asks nothing", () => {
      const ledger = ledgerOf(signedAt("b1", "2026-12-14T15:05:00.000Z"));
      expect(sign("2026-12-14T15:05:00.000Z", ledger)?.itemId).toBe("intent-change:w/i");
      expect(sign("2026-12-14T16:00:00.000Z", ledger)?.itemId).toBe("intent-change:w/i");
      expect(sign("2000-01-01T00:00:00.000Z", undefined)?.itemId).toBe("intent-change:w/i");
      expect(sign("2000-01-01T00:00:00.000Z", ledgerOf())?.itemId).toBe("intent-change:w/i");
    });

    it("is held to the earliest valid signature at the current content: a retirement, another content and a revoked signer are not it", () => {
      const early = signedAt("b1", "2026-12-14T15:00:00.000Z");
      const ledger = ledgerOf(
        signedAt("b-1", "2026-12-14T09:00:00.000Z", { itemId: "intent-change:w/other" }),
        signedAt("b0", "2026-12-14T18:00:00.000Z", { changeKind: "retire" }),
        signedAt("b0b", "2026-12-14T19:00:00.000Z", { surfaceHash: "other" }),
        { ...signedAt("b0c", "2026-12-14T20:00:00.000Z"), signer: { status: "revoked" } },
        early,
        signedAt("b2", "2026-12-14T21:00:00.000Z"),
        // another item at the same content, signed earlier than all of them, is not the intent change's signature
        signedAt("b-1", "2026-12-14T09:00:00.000Z", { itemId: "intent-change:w/other" }),
      );
      expect(sign("2026-12-14T15:00:00.000Z", ledger)?.itemId).toBe("intent-change:w/i");
      expect(refusal(() => sign("2026-12-14T14:59:59.000Z", ledger)).code).toBe(
        "eval.intent-after-record",
      );
    });

    it("an earliest signature by the order of the ledger, not of the records' map", () => {
      const ledger = {
        batches: [{ batchId: "b-late" }, { batchId: "b-early" }],
        records: new Map([
          ["r1", signedAt("b-early", "2026-12-14T15:00:00.000Z")],
          ["r2", signedAt("b-late", "2026-12-14T17:00:00.000Z")],
        ]),
      };
      expect(refusal(() => sign("2026-12-14T16:00:00.000Z", ledger)).code).toBe(
        "eval.intent-after-record",
      );
    });

    it("a signed time that does not read refuses too: the order cannot be told", () => {
      const ledger = ledgerOf(signedAt("b1", "not-a-date"));
      expect(refusal(() => sign("2030-01-01T00:00:00.000Z", ledger)).code).toBe(
        "eval.intent-after-record",
      );
    });
  });

  it("is refused where its scope is unusable, naming every problem", () => {
    mocks.scopeProblemsOf.mockReturnValue(["no cohorts", "names an invariant"]);

    const error = refusal(() =>
      approvedIntentOf(contextOf({ intent: "w/i" }), found(ItemState.Approved), "eval approve"),
    );

    expect([error.kind, error.code]).toEqual(["usage", "eval.intent-scope"]);
    expect(error.message).toBe(
      "agboss eval approve: intent-change:w/i: no cohorts; names an invariant",
    );
    expect(mocks.scopeProblemsOf).toHaveBeenCalledWith(current.intent);
  });
});

describe("what no intent change can cover", () => {
  const intent = {
    itemId: "intent-change:w/i",
    current: asFixture<Parameters<typeof requireCovered>[1]["current"]>({
      intent: { scope: { cohorts: ["region:eu", "tier:gold"] } },
    }),
  };
  const item = (
    itemId: string,
    parts: Partial<{ invariant: boolean; baseCohorts: string[] }> = {},
  ) => ({
    itemId,
    moves: ["x"],
    baseCohorts: ["region:eu"],
    invariant: false,
    ...parts,
  });
  const refusal = (items: ReturnType<typeof item>[]) => {
    try {
      requireCovered("eval approve", intent, items);
    } catch (caught) {
      return caught as CliError;
    }
    return undefined;
  };

  beforeEach(() => {
    mocks.intentMissOf.mockReturnValue(undefined);
  });

  it("is nothing for items inside the scope that guard no invariant", () => {
    expect(refusal([item("case:s/a"), item("case:s/b")])).toBeUndefined();
    expect(refusal([])).toBeUndefined();
    expect(mocks.intentMissOf).toHaveBeenCalledWith(
      intent.current.intent,
      expect.objectContaining({ itemId: "case:s/a", cohorts: ["region:eu"] }),
    );
  });

  it("is an invariant, whatever the scope: no intent change covers one", () => {
    const one = refusal([item("case:s/a", { invariant: true }), item("case:s/b")]);
    const several = refusal([
      item("case:s/a", { invariant: true }),
      item("case:s/b", { invariant: true }),
    ]);

    expect([one?.kind, one?.code]).toEqual(["usage", "eval.intent-covers-invariant"]);
    expect(one?.message).toBe(
      "agboss eval approve: case:s/a guards an invariant: no intent change covers an invariant",
    );
    expect(several?.message).toBe(
      "agboss eval approve: case:s/a, case:s/b guard an invariant: no intent change covers an invariant",
    );
  });

  it("is a case whose cohorts the scope does not reach, naming the scope and the cohorts it had", () => {
    mocks.intentMissOf.mockImplementation((_intent: unknown, target: { cohorts: string[] }) =>
      target.cohorts.includes("region:us") ? { dimension: "cohorts", why: "x" } : undefined,
    );

    const error = refusal([
      item("case:s/a"),
      item("case:s/b", { baseCohorts: ["region:us"] }),
      item("case:s/c", { baseCohorts: ["region:us", "*"] }),
    ]);

    expect([error?.kind, error?.code]).toEqual(["usage", "eval.intent-scope"]);
    expect(error?.message).toBe(
      "agboss eval approve: the scope of intent-change:w/i (region:eu, tier:gold) does not cover the cohorts case:s/b had when it was approved (region:us); case:s/c had when it was approved (region:us, *)",
    );
  });
});

describe("what asks for an intent change", () => {
  const item = (n: number, moves: string[] | undefined = ["expect"]) => ({
    itemId: `case:s/${String(n)}`,
    moves,
    baseCohorts: ["*"],
    invariant: false,
  });

  it("is named: the items, what moved in each, and how to get one signed", () => {
    expect(
      intentRequiredMessage("eval approve", [
        item(1),
        item(2, ["expect", "task"]),
        { ...item(3), moves: undefined },
      ]),
    ).toBe(
      "agboss eval approve: 3 items change what is right and are signed under an approved intent change, whatever they are called: case:s/1 (expect); case:s/2 (expect, task); case:s/3 (its earlier approval records no parts) — write eval-suites/intent-changes/<workflow>/<id>.intent.yaml, have it signed (agboss eval approve --item intent-change:<workflow>/<id>), then pass --intent <workflow>/<id>",
    );
  });

  it("names five items, and how many more there are", () => {
    const five = intentRequiredMessage(
      "eval deprecate",
      [1, 2, 3, 4, 5].map((n) => item(n)),
    );
    const seven = intentRequiredMessage(
      "eval deprecate",
      [1, 2, 3, 4, 5, 6, 7].map((n) => item(n)),
    );

    expect(five).toContain("5 items change what is right");
    expect(five).toContain("case:s/5 (expect) — write");
    expect(five).not.toContain("more");
    expect(seven).toContain("7 items change what is right");
    expect(seven).toContain("case:s/5 (expect); … 2 more — write");
    expect(seven).not.toContain("case:s/6");
  });
});

describe("what the chosen items allow", () => {
  const found = (intents: Record<string, unknown> = {}) =>
    asFixture<Analysis>({ intentFiles: { intents: new Map(Object.entries(intents)) } });
  const chosen = [
    statusOf("case:s/a", ItemState.Stale),
    statusOf("intent-change:w/i", ItemState.Draft),
  ];
  const semantic = [
    { itemId: "case:s/a", moves: ["expect"], baseCohorts: ["*"], invariant: false },
  ];
  const refusal = (run: () => void): CliError | undefined => {
    try {
      run();
    } catch (caught) {
      return caught as CliError;
    }
    return undefined;
  };

  it("is anything that changes nothing of what is right, with no --intent, and what changes it, with one", () => {
    expect(
      refusal(() => {
        requireIntentFits(chosen, found(), [], false);
      }),
    ).toBeUndefined();
    expect(
      refusal(() => {
        requireIntentFits(chosen, found(), semantic, true);
      }),
    ).toBeUndefined();
  });

  it("asks for an intent change where an item changes what is right and none was named", () => {
    const error = refusal(() => {
      requireIntentFits(chosen, found(), semantic, false);
    });

    expect([error?.kind, error?.code]).toEqual(["usage", "eval.intent-required"]);
    expect(error?.message).toBe(intentRequiredMessage("eval approve", semantic));
  });

  it("refuses an intent change that no item needs: a signature is never given a made-up one", () => {
    const error = refusal(() => {
      requireIntentFits(chosen, found(), [], true);
    });

    expect([error?.kind, error?.code]).toEqual(["usage", "usage.option-value"]);
    expect(error?.message).toBe(
      "--intent names the intent change a change of what is right is signed under, and no item chosen changes what is right: a signature is never given a made-up intent change — see agboss help eval approve",
    );
  });

  it("refuses to sign an intent change whose scope is unusable, naming the item and every problem", () => {
    mocks.scopeProblemsOf.mockImplementation((intent: { id: string }) =>
      intent.id === "bad" ? ["no cohorts", "names an invariant"] : [],
    );

    const error = refusal(() => {
      requireIntentFits(
        chosen,
        found({ "intent-change:w/i": { intent: { id: "bad" } } }),
        [],
        false,
      );
    });

    expect([error?.kind, error?.code]).toEqual(["usage", "eval.intent-scope"]);
    expect(error?.message).toBe(
      "agboss eval approve: intent-change:w/i is not signed: no cohorts; names an invariant",
    );
    expect(
      refusal(() => {
        requireIntentFits(
          chosen,
          found({ "intent-change:w/i": { intent: { id: "fine" } } }),
          [],
          false,
        );
      }),
    ).toBeUndefined();
  });
});
