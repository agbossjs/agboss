/**
 * #633 (undo shard) — the undo a held-back visit owes (#675, `held-undo.ts`) on its own, its unwind
 * scripted: the newest open entry its undo action undoes — never a closed one, never another
 * action's —, undone as an undo of its own (its key only, no body awaited, no seal, the
 * application's bound), its spend to the budgets, and one an earlier pass undid closed by its mark.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPENSATION_TIMEOUT,
  CompensationEntryStatus,
  CompensationReason,
  type HeldVisitSite,
} from "../../../src/flow/compensation.js";
import { KeyedEffectKind } from "../../../src/flow/context/keyed-effects.js";
import { heldUndoOf, owedEntryOf } from "../../../src/flow/runtime/compensation/held-undo.js";
import type { UnwindSite } from "../../../src/flow/runtime/compensation/unwind.js";
import { markUndone } from "../../../src/flow/runtime/compensation/unwinding-marks.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { seconds } from "../../../src/units/index.js";
import { closedOf, entryOf, TREE } from "./fixtures/compensation-entries.js";
import { asFixture } from "../../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({ unwound: vi.fn(), heldForPerson: vi.fn() }));

vi.mock("../../../src/flow/runtime/compensation/unwind.js", () => ({ unwound: mocks.unwound }));
vi.mock("../../../src/flow/runtime/compensation/undo-person.js", () => ({
  heldForPerson: mocks.heldForPerson,
}));

const USAGE = recordToolCost("release-room-action", 0.5);
/** `USAGE` as the budgets have it once they counted it. */
const COUNTED = recordToolCost("release-room-action", 0.75);

function siteOf(entries: HeldVisitSite["entries"], parts?: HeldVisitSite["parts"]) {
  const record = vi.fn(() => Promise.resolve());
  const site: HeldVisitSite = {
    node: { id: "release-room-action" },
    entries,
    scope: {},
    frame: { execution: { tenant: { tenantId: "acme" }, executionId: "root-1" } },
    parts,
    clock: {},
    deps: {
      graph: {},
      container: {},
      components: new Map(),
      limits: { budgets: { record, tally: () => [COUNTED] } },
    },
  } as never;
  return { site, record };
}

/** The unwind the held undo asked for. */
const unwindAsked = (): UnwindSite => mocks.unwound.mock.calls[0]?.[0] as UnwindSite;

beforeEach(() => {
  mocks.unwound.mockReset();
  mocks.heldForPerson.mockReset();
  mocks.heldForPerson.mockResolvedValue(undefined);
  mocks.unwound.mockImplementation((site: UnwindSite) =>
    Promise.resolve({
      closed: site.known
        .filter((entry) => entry.status === CompensationEntryStatus.Open)
        .map((entry) => closedOf(entry)),
      usage: [USAGE],
      failures: [],
      finish: () => Promise.resolve(),
    }),
  );
});

describe("#633: the entry a held-back visit owes", () => {
  it("none open of its undo action: nothing undone", async () => {
    const { site } = siteOf([
      closedOf(entryOf("closed")),
      entryOf("other", { compensator: "release-seat-action" }),
    ]);

    expect(await heldUndoOf(site)).toEqual({});
    expect(mocks.unwound).not.toHaveBeenCalled();
  });

  it("the newest open one of its undo action, by its place in the tree's order", async () => {
    const { site } = siteOf([
      entryOf("newest", { sequence: 3 }),
      entryOf("oldest", { sequence: 1 }),
      entryOf("middle", { sequence: 2 }),
      entryOf("seat", { sequence: 4, compensator: "release-seat-action" }),
      closedOf(entryOf("closed", { sequence: 5 })),
    ]);

    await heldUndoOf(site);

    const unwind = unwindAsked();
    expect(unwind.known.map((entry) => entry.key)).toEqual(["newest"]);
    expect([unwind.covers(entryOf("newest")), unwind.covers(entryOf("middle"))]).toEqual([
      true,
      false,
    ]);
  });

  it("#1621: one refund for two visits: the visit that was only given the payment falls with the one that paid", async () => {
    const charge = {
      ...{ name: "charge", kind: KeyedEffectKind.Write, maker: "root-1" },
      ...{ businessKey: "order-42", expiresAt: null },
    };
    const madeBy = { nodeId: "reserve-room-action", visitNumber: 1 };
    const paid = entryOf("paid", { effects: { keyed: [charge], besides: [] } });
    const again = entryOf("again", {
      sequence: 2,
      compensated: { ...paid.compensated, visitNumber: 2 },
      effects: { keyed: [{ ...charge, madeBy }], besides: [] },
    });
    const { site } = siteOf([paid, again]);

    await heldUndoOf(site);

    const { known, covers } = unwindAsked();
    expect(known.map((entry) => entry.key)).toEqual(["paid"]);
    expect([paid, again, entryOf("other")].map((entry) => covers(entry))).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("#1621: nothing when the one its values name is another execution's payment: never an older one in its place", async () => {
    const foreign = { own: [], others: [{ name: "charge", executionId: "e-9" }] };
    const read = (valueId: string) => ({
      input: { order: { slot: "OrderDto", valueId, value: {} } },
    });
    const { site } = siteOf([
      entryOf("own", read("v-1") as never),
      entryOf("foreign", { sequence: 2, foreign, ...read("v-2") } as never),
    ]);
    const scope = { OrderDto: { valueId: "v-2" } } as never;

    expect(await heldUndoOf({ ...site, scope })).toEqual({});
    expect(mocks.unwound).not.toHaveBeenCalled();
  });

  it("#1621: nothing when the one its values name is a failed step's, or was skipped before", async () => {
    const undoSkipped = { own: [], others: [{ name: "charge", executionId: "e-9" }] };
    const status = CompensationEntryStatus.Committed;
    for (const settled of [{ isFailedStep: true }, { undoSkipped }] as const) {
      const { site } = siteOf([entryOf("newest", { status, ...settled })]);

      expect(await heldUndoOf(site)).toEqual({});
    }
    expect(mocks.unwound).not.toHaveBeenCalled();
  });

  it("#1281: its own, never a newer one a child moved up with the same undo action", async () => {
    const { site } = siteOf([
      entryOf("own", { sequence: 1 }),
      entryOf("moved", { sequence: 2, childPath: ["trip-child-workflow"], heldBy: "root-1" }),
    ]);

    await heldUndoOf(site);

    expect(unwindAsked().known.map((entry) => entry.key)).toEqual(["own"]);
  });

  it("#1281: none when only a child's moved entry names its undo action", async () => {
    const { site } = siteOf([
      entryOf("moved", { childPath: ["trip-child-workflow"], heldBy: "root-1" }),
    ]);

    expect(await heldUndoOf(site)).toEqual({});
    expect(mocks.unwound).not.toHaveBeenCalled();
  });
});

describe("#633: undone as an undo of its own", () => {
  it("no body awaited, no seal, the default bound, its spend to the budgets, its entry closed", async () => {
    const { site, record } = siteOf([entryOf("room")]);

    const held = await heldUndoOf(site);
    const unwind = unwindAsked();
    await unwind.record([USAGE]);

    expect(unwind.runs({} as never)).toBe(false);
    expect({ isSealing: unwind.isSealing, timeout: unwind.timeout }).toEqual({
      isSealing: false,
      timeout: COMPENSATION_TIMEOUT,
    });
    expect(unwind.tree).toEqual({ tenantId: "acme", rootExecutionId: "root-1" });
    expect(unwind.undoSiteOf(entryOf("room")).reason).toBe(CompensationReason.SidePath);
    expect(record).toHaveBeenCalledWith([USAGE]);
    expect(unwind.tally([USAGE])).toEqual([COUNTED]);
    expect(held).toEqual({ compensations: [closedOf(entryOf("room"))], usage: [USAGE] });
  });

  it("the application's bound and its tree keys: an earlier pass's undo closed by its mark", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await markUndone({ trees, tree: TREE }, closedOf(entryOf("room")));
    const parts = { timeout: seconds(3), registry: {} as never, trees };
    const { site } = siteOf([entryOf("room")], parts);

    const held = await heldUndoOf(site);

    expect(unwindAsked().timeout).toBe(seconds(3));
    expect(held.compensations?.map((entry) => entry.status)).toEqual([
      CompensationEntryStatus.Closed,
    ]);
    expect(held.usage).toEqual([USAGE]);
  });

  it("owedEntryOf returns only an open own entry matching the node", () => {
    const open = entryOf("open");
    const node = asFixture<Parameters<typeof owedEntryOf>[0]["node"]>({
      id: "release-room-action",
    });
    expect(owedEntryOf({ entries: [], node, scope: {} })).toBeUndefined();
    expect(owedEntryOf({ entries: [open], node, scope: {} })).toBe(open);
    expect(owedEntryOf({ entries: [closedOf(open)], node, scope: {} })).toBeUndefined();
    const mixed = entryOf("mixed", {
      foreign: { own: ["reserve-room-action"], others: [{ name: "charge", executionId: "e-9" }] },
    });
    expect(owedEntryOf({ entries: [mixed], node, scope: {} })).toBeUndefined();
  });

  it("holds for a person when the entry mixes own and foreign effects, writing skipped entries with or without parts/lease", async () => {
    const foreign = {
      own: ["reserve-room-action"],
      others: [{ name: "charge", executionId: "e-9" }],
    };
    const mixed = entryOf("mixed", { foreign });
    const write = vi.fn();
    const parts = asFixture<NonNullable<HeldVisitSite["parts"]>>({ registry: { write } });
    const withLease = siteOf([mixed], parts);
    const frameWithLease = asFixture<HeldVisitSite["frame"]>({
      execution: {
        tenant: { tenantId: "acme" },
        executionId: "root-1",
        lease: { scopeKey: "scope-1" },
      },
    });
    const res = await heldUndoOf({ ...withLease.site, frame: frameWithLease });

    expect(mocks.heldForPerson).toHaveBeenCalledWith(
      expect.objectContaining({ about: mixed, notOwn: foreign }),
      expect.objectContaining({
        frame: frameWithLease,
        tree: TREE,
        parts,
        all: [mixed],
      }),
    );
    expect(write).toHaveBeenCalledExactlyOnceWith(
      TREE,
      [
        expect.objectContaining({
          key: "mixed",
          status: CompensationEntryStatus.Committed,
          undoSkipped: foreign,
        }),
      ],
      "scope-1",
    );
    expect(res.compensations).toHaveLength(1);

    write.mockClear();
    const noScope = await heldUndoOf(withLease.site);
    expect(write).toHaveBeenCalledExactlyOnceWith(TREE, noScope.compensations, undefined);

    const noParts = siteOf([mixed]);
    const resNoParts = await heldUndoOf(noParts.site);
    expect(resNoParts.compensations).toHaveLength(1);
    expect(mocks.unwound).not.toHaveBeenCalled();
  });
});
