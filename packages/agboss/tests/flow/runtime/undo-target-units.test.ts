/** #1621 — which entries a visit of an undo action is about, and whose effects its step got. */
import { describe, expect, it, vi } from "vitest";
import {
  CompensationEntryStatus,
  CompensationStatus,
  type CompensationEntry,
} from "../../../src/flow/compensation.js";
import {
  foreignEffectsOf,
  foreignOf,
  isAllForeign,
  isMixed,
  mixedText,
  NAMED_MAX,
  reliantsText,
  type MixedEffects,
} from "../../../src/flow/runtime/compensation/foreign-effects.js";
import { keptMixedOf, TEXT_MAX } from "../../../src/flow/runtime/compensation/mixed-kept.js";
import {
  assertNoneMixed,
  keepMixed,
  keepMixedOnThrow,
} from "../../../src/flow/runtime/compensation/mixed-steps.js";
import { lookedAtBy, undoSkippedAt } from "../../../src/flow/runtime/compensation/skipped-undo.js";
import { stepEffectsOf } from "../../../src/flow/runtime/compensation/step-effects.js";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { runInFrame } from "../../../src/flow/context/frame.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { markEffectsTold } from "../../../src/flow/runtime/compensation/unknown-effects.js";
import { UndoMark } from "../../../src/infrastructure/effect-undo.js";
import { asFixture } from "../../helpers/as-fixture.js";
import {
  isUndoTarget,
  leavesEntry,
  touchesCompensations,
} from "../../../src/flow/runtime/compensation/undo-target.js";
import { undoGuarded } from "../../../src/flow/runtime/compensation/undo-guard.js";
import { noteEffect, EffectMaker } from "../../../src/flow/context/effect-makers.js";
import { KeyedEffectKind } from "../../../src/flow/context/keyed-effects.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { StepDescriptor } from "../../../src/flow/context/execution-context.js";
import { closedOf, entryOf } from "./fixtures/compensation-entries.js";

const FOREIGN: MixedEffects = { own: [], others: [{ name: "charge", executionId: "e-1" }] };
const { Committed } = CompensationEntryStatus;

const skipped = (entry: CompensationEntry): CompensationEntry => {
  const closed = closedOf(entry, CompensationStatus.Skipped);
  const { others } = FOREIGN;
  return closed.undo === undefined
    ? closed
    : { ...closed, undo: { ...closed.undo, skipped: { otherSteps: [], others } } };
};

describe("isUndoTarget", () => {
  it.each([
    ["an open entry", entryOf("k"), true],
    ["a committed one of own effects", entryOf("k", { status: Committed }), false],
    ["a committed one with another's", entryOf("k", { status: Committed, foreign: FOREIGN }), true],
    ["a failed step's", entryOf("k", { status: Committed, isFailedStep: true }), true],
    ["one that was undone", closedOf(entryOf("k")), false],
    ["one whose undo was skipped", skipped(entryOf("k", { foreign: FOREIGN })), true],
    ["one whose undo ran on the side path", entryOf("k", { isUndoSettled: true }), false],
    ["one whose undo a visit skipped", entryOf("k", { undoSkipped: FOREIGN }), true],
    ["a child's", entryOf("k", { childPath: ["child-workflow"] }), false],
    ["a closed one with foreign effects", closedOf(entryOf("k", { foreign: FOREIGN })), false],
    ["one of another undo action", entryOf("k", { compensator: "other-action" }), false],
  ] as const)("%s", (_what, entry, is) => {
    expect(isUndoTarget(entry, "release-room-action")).toBe(is);
  });
});

describe("touchesCompensations and leavesEntry", () => {
  const action = (id: string, compensateWith?: unknown) => ({
    id,
    declaration: asFixture<Parameters<typeof touchesCompensations>[0]["declaration"]>({
      kind: ComponentKind.Action,
      options: { compensateWith },
    }),
  });
  const finish = (id: string) => ({
    id,
    declaration: asFixture<Parameters<typeof touchesCompensations>[0]["declaration"]>({
      kind: ComponentKind.WorkflowFinish,
      options: {},
    }),
  });
  const otherKind = (id: string, compensateWith?: unknown) => ({
    id,
    declaration: asFixture<Parameters<typeof touchesCompensations>[0]["declaration"]>({
      kind: ComponentKind.Router,
      options: { compensateWith },
    }),
  });

  it("classifies actions, finishes, committers, undo targets, and unrelated nodes", () => {
    const open = entryOf("open", { committer: "commit-a", compensator: "undo-a" });
    const childOpen = entryOf("child", {
      committer: "commit-c",
      compensator: "undo-c",
      childPath: ["child"],
    });
    const committed = entryOf("done", { status: Committed, committer: "commit-b" });

    expect(touchesCompensations(action("a", Object), [])).toBe(true);
    expect(touchesCompensations(otherKind("r", Object), [])).toBe(false);
    expect(touchesCompensations(finish("f"), [open])).toBe(true);
    expect(touchesCompensations(finish("f"), [committed])).toBe(false);
    expect(touchesCompensations(action("commit-a"), [open])).toBe(true);
    expect(touchesCompensations(action("commit-c"), [childOpen])).toBe(false);
    expect(touchesCompensations(action("commit-b"), [committed])).toBe(false);
    expect(touchesCompensations(action("undo-a"), [open])).toBe(true);
    expect(touchesCompensations(otherKind("commit-a"), [open])).toBe(false);
    expect(touchesCompensations(otherKind("undo-a"), [open])).toBe(false);
    expect(touchesCompensations(action("plain"), [open, committed])).toBe(false);
  });

  it("leavesEntry returns false without compensations or keyed effects, and true with a keyed effect", () => {
    const step = asFixture<StepDescriptor>({
      nodeId: "plain",
      visitNumber: 1,
      idempotencyKey: "k-1",
    });
    const plainNode = asFixture<Parameters<typeof leavesEntry>[0]["node"]>(action("plain"));
    const plainFrame = asFixture<Parameters<typeof leavesEntry>[0]["frame"]>({ step });
    expect(leavesEntry({ node: plainNode, entries: [], frame: plainFrame })).toBe(false);

    noteEffect(
      { step },
      {
        name: "charge",
        maker: EffectMaker.Own,
        keyed: {
          kind: KeyedEffectKind.Write,
          name: "charge",
          businessKey: "bk",
          expiresAt: null,
        },
      },
    );
    expect(leavesEntry({ node: plainNode, entries: [], frame: plainFrame })).toBe(true);
  });

  it("undoGuarded runs directly without loading skipped-undo when no entry targets the node", async () => {
    const runner = () =>
      Promise.resolve(asFixture<Awaited<ReturnType<ReturnType<typeof undoGuarded>>>>({ read: [] }));
    const wrapped = undoGuarded(
      asFixture<Parameters<typeof undoGuarded>[0]>({ id: "plain" }),
      asFixture<Parameters<typeof undoGuarded>[1]>({}),
      runner,
    );
    await expect(
      wrapped(
        asFixture<Parameters<ReturnType<typeof undoGuarded>>[0]>({ compensations: [] }),
        undefined,
      ),
    ).resolves.toStrictEqual({ read: [] });
  });
});

describe("isAllForeign", () => {
  it.each([
    ["none noted", undefined, false],
    ["all made by other executions", FOREIGN, true],
    ["an own one beside it", { ...FOREIGN, own: ["label"] }, false],
    ["one nobody knows the maker of", { own: [], others: [{ name: "charge" }] }, false],
  ] as const)("%s", (_what, foreign, is) => {
    expect(isAllForeign(foreign)).toBe(is);
  });
});

describe("mixedText", () => {
  it("names both sides, and whose the others are", () => {
    expect(
      mixedText({
        own: ["label", "charge"],
        others: [{ name: "charge", executionId: "e-1" }, { name: "fee" }],
      }),
    ).toBe(
      "its own effects: label, charge; not its own: charge, made by execution e-1; fee, made by an execution the store does not name",
    );
    expect(mixedText({ own: ["label"], others: [] })).toBe("its own effects: label");
    expect(
      mixedText({
        own: [],
        others: [],
        otherSteps: [
          { name: "s1" },
          { name: "s2", step: "pay", visitNumber: 2, itemIndex: 3 },
          { name: "s3", step: "pay", visitNumber: 1, undo: "refund" },
        ],
        reliedOn: [
          {
            name: "r1",
            executionIds: ["e-2"],
            unlisted: 2,
            visits: [{ nodeId: "n", visitNumber: 1, itemIndex: 0 }],
            unlistedVisits: 1,
          },
        ],
        expired: ["exp-1"],
        pending: ["pend-1"],
      }),
    ).toBe(
      "its own effects: none known; not its own: s1, which another step of the execution undoes; s2, which pay (visit 2, item 3) made; s3, which refund undoes for pay (visit 1); r1, which e-2, up to 2 more executions, n (visit 1, item 0), up to 1 more visits relies on; exp-1, whose record expired, so nobody can say who relies on it; pend-1, which is still pending",
    );
    expect(reliantsText({ name: "r", executionIds: ["a", "b"] })).toBe("a, b");
  });

  it("foreignOf, foreignEffectsOf, and isMixed preserve unknown makers first and cap lists at NAMED_MAX", () => {
    expect(foreignOf({ name: "a" })).toStrictEqual({ name: "a" });
    expect(foreignOf({ name: "a", executionId: "e-1" })).toStrictEqual({
      name: "a",
      executionId: "e-1",
    });
    expect(
      isMixed({
        own: [],
        others: [{ name: "a", executionId: "e-1" }, { name: "b" }],
      }),
    ).toBe(true);

    const step = asFixture<StepDescriptor>({
      nodeId: "n",
      visitNumber: 1,
      idempotencyKey: "k-foreign",
    });
    for (let i = 0; i < 12; i += 1) {
      noteEffect({ step }, { name: `own-${String(i)}`, maker: EffectMaker.Own });
      noteEffect(
        { step },
        { name: `other-${String(i)}`, maker: EffectMaker.Other, executionId: "e-1" },
      );
    }
    noteEffect({ step }, { name: "unk-1", maker: EffectMaker.Unknown });
    const mixed = foreignEffectsOf(step);
    expect(mixed?.own).toHaveLength(NAMED_MAX);
    expect(mixed?.others).toHaveLength(NAMED_MAX);
    expect(mixed?.others[0]).toStrictEqual({ name: "unk-1" });
  });
});

describe("mixed-kept, mixed-steps, skipped-undo, and step-effects units", () => {
  it("keptMixedOf validates records, truncates long text, drops malformed items, and omits empty optional arrays", () => {
    expect(keptMixedOf(null)).toBeUndefined();
    expect(keptMixedOf({ own: [], others: [] })).toStrictEqual({ own: [], others: [] });
    expect(
      keptMixedOf({
        own: ["a".repeat(TEXT_MAX + 10), 42],
        others: [null, { name: 1 }, { name: "f", executionId: "e-1" }],
        otherSteps: [null, { name: 1 }, { name: "s", visitNumber: "bad", itemIndex: 2 }],
        reliedOn: [
          null,
          { name: 1 },
          {
            name: "r",
            executionIds: ["e-2"],
            visits: [null, { nodeId: "n" }, { visitNumber: 1 }, { nodeId: "n", visitNumber: 1 }],
          },
        ],
        expired: [123],
        pending: [],
      }),
    ).toStrictEqual({
      own: ["a".repeat(TEXT_MAX)],
      others: [{ name: "f", executionId: "e-1" }],
      otherSteps: [{ name: "s", itemIndex: 2 }],
      reliedOn: [{ name: "r", executionIds: ["e-2"], visits: [{ nodeId: "n", visitNumber: 1 }] }],
    });
  });

  it("keepMixed, assertNoneMixed, and keepMixedOnThrow handle empty/missing stores, holds, and spend errors", async () => {
    const tree = { tenantId: "acme", rootExecutionId: "root-1" };
    const e1 = { ...entryOf("a", { executionId: "exec-1" }), foreign: FOREIGN };
    const e2 = { ...entryOf("b", { executionId: "exec-2" }), foreign: FOREIGN };
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());

    const partsWithTrees = asFixture<NonNullable<Parameters<typeof keepMixed>[0]["parts"]>>({
      trees,
    });
    const emptyTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await keepMixed(
      {
        tree,
        parts: asFixture<NonNullable<Parameters<typeof keepMixed>[0]["parts"]>>({
          trees: emptyTrees,
        }),
      },
      [],
    );
    expect(await emptyTrees.findByIdInTree(tree, "@agboss/effects-unknown/0")).toBeUndefined();
    await keepMixed({ tree, parts: undefined }, [e1]);
    await keepMixed({ tree, parts: partsWithTrees }, [e1, e2]);
    expect(await trees.findByIdInTree(tree, "@agboss/effects-unknown/0")).toMatchObject({
      of: "exec-1",
      effects: [{ executionId: "exec-1" }],
    });
    expect(await trees.findByIdInTree(tree, "@agboss/effects-unknown/1")).toMatchObject({
      of: "exec-2",
      effects: [{ executionId: "exec-2" }],
    });

    await expect(assertNoneMixed({ tree, parts: undefined }, [])).resolves.toBeUndefined();
    await expect(assertNoneMixed({ tree, parts: undefined }, [e1])).rejects.toThrow(
      /reserve-room-action/,
    );
    await expect(
      assertNoneMixed(
        {
          tree,
          parts: asFixture<NonNullable<Parameters<typeof assertNoneMixed>[0]["parts"]>>({
            trees,
            isHeld: () => Promise.resolve(true),
          }),
        },
        [e1],
      ),
    ).rejects.toThrow(/reserve-room-action/);
    await markEffectsTold({ trees, tree });
    await expect(
      assertNoneMixed(
        {
          tree,
          parts: asFixture<NonNullable<Parameters<typeof assertNoneMixed>[0]["parts"]>>({
            trees,
            isHeld: () => Promise.resolve(true),
          }),
        },
        [e1],
      ),
    ).rejects.toThrow(/reserve-room-action/);
    await expect(assertNoneMixed({ tree, parts: partsWithTrees }, [e1])).resolves.toBeUndefined();
    await expect(
      assertNoneMixed(
        {
          tree,
          parts: asFixture<NonNullable<Parameters<typeof assertNoneMixed>[0]["parts"]>>({
            trees,
            isHeld: () => Promise.resolve(false),
          }),
        },
        [e1],
      ),
    ).resolves.toBeUndefined();

    const warnings: { event: string; text: string; subject: unknown }[] = [];
    const log = {
      warn: (event: string, text: string, subject: unknown) => {
        warnings.push({ event, text, subject });
      },
    };
    const origErr = new Error("loop failed");
    await expect(
      keepMixedOnThrow(
        {
          tree,
          parts: asFixture<NonNullable<Parameters<typeof keepMixedOnThrow>[0]["parts"]>>({ log }),
          record: () => Promise.reject(new Error("ledger down")),
        },
        [],
        [],
        origErr,
      ),
    ).rejects.toBe(origErr);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.event).toBe("compensation.spend-unrecorded");
    expect(warnings[0]?.text).toContain("ledger down");
    expect(warnings[0]?.subject).toStrictEqual({ executionId: "root-1", tenantId: "acme" });

    const handOver = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    await expect(
      keepMixedOnThrow(
        { tree, parts: undefined, record: () => Promise.reject(handOver) },
        [],
        [],
        origErr,
      ),
    ).rejects.toBe(handOver);
    await expect(
      keepMixedOnThrow(
        { tree, parts: undefined, record: () => Promise.reject(new Error("no log")) },
        [],
        [],
        origErr,
      ),
    ).rejects.toBe(origErr);
    await expect(
      keepMixedOnThrow(
        {
          tree,
          parts: asFixture<NonNullable<Parameters<typeof keepMixedOnThrow>[0]["parts"]>>({
            log: undefined,
          }),
          record: () => Promise.reject(new Error("no log")),
        },
        [],
        [],
        origErr,
      ),
    ).rejects.toBe(origErr);
  });

  it("stepEffectsOf returns undefined without keyed effects and caps besides at NAMED_MAX", () => {
    const emptyStep = asFixture<StepDescriptor>({
      nodeId: "n",
      visitNumber: 1,
      idempotencyKey: "k-empty",
    });
    expect(stepEffectsOf(emptyStep)).toBeUndefined();

    const step = asFixture<StepDescriptor>({
      nodeId: "n",
      visitNumber: 1,
      idempotencyKey: "k-step",
    });
    noteEffect(
      { step },
      {
        name: "k",
        maker: EffectMaker.Own,
        keyed: { kind: KeyedEffectKind.Write, name: "k", businessKey: "bk", expiresAt: null },
      },
    );
    noteEffect({ step }, { name: "other", maker: EffectMaker.Other, executionId: "e-2" });
    for (let i = 0; i < 12; i += 1) {
      noteEffect({ step }, { name: `own-${String(i)}`, maker: EffectMaker.Own });
    }
    const effects = stepEffectsOf(step);
    expect(effects?.besides).toHaveLength(NAMED_MAX);
    expect(effects?.besides).not.toContain("other");
  });

  it("undoSkippedAt handles missing frame, missing choice, and left/skipped store verdicts", async () => {
    const node = asFixture<Parameters<typeof undoSkippedAt>[0]["node"]>({
      id: "release-room-action",
    });
    const deps = asFixture<Parameters<typeof undoSkippedAt>[0]["deps"]>({
      graph: {},
      compensation: {},
    });
    const state = asFixture<Parameters<typeof undoSkippedAt>[0]["state"]>({
      runId: "root-1",
      scope: {},
      compensations: [],
    });

    await expect(undoSkippedAt({ node, deps, state, config: undefined })).rejects.toThrow(
      /release-room-action read step outside an execution/,
    );

    const step = asFixture<StepDescriptor>({
      nodeId: "release-room-action",
      visitNumber: 1,
      idempotencyKey: "k",
    });
    const frame = asFixture<Parameters<typeof runInFrame>[0]>({
      execution: {
        executionId: "root-1",
        threadId: "t-1",
        tenant: { tenantId: "acme" },
        root: { executionId: "root-1" },
        signal: new AbortController().signal,
        lease: { scopeKey: "acme/root-1", tenantId: "acme", leaseExecutionId: "root-1", token: 1 },
      },
      step,
    });
    expect(
      await runInFrame(frame, () => undoSkippedAt({ node, deps, state, config: undefined })),
    ).toBeUndefined();
    expect(lookedAtBy(step)).toBeUndefined();

    const charge = {
      kind: KeyedEffectKind.Write,
      name: "charge",
      businessKey: "bk",
      expiresAt: null,
    };
    const entry = entryOf("k-1", { effects: { keyed: [charge], besides: [] } });
    const withEntry = asFixture<Parameters<typeof undoSkippedAt>[0]["state"]>({
      ...state,
      compensations: [entry],
    });
    const skipWarnings: { event: string; text: string; subject: unknown }[] = [];
    const skipTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const skipStep = asFixture<StepDescriptor>({
      nodeId: "release-room-action",
      visitNumber: 2,
      idempotencyKey: "k-2",
    });
    const skipFrame = asFixture<Parameters<typeof runInFrame>[0]>({ ...frame, step: skipStep });
    const skippedRes = await runInFrame(skipFrame, () =>
      undoSkippedAt({
        node,
        deps: asFixture<Parameters<typeof undoSkippedAt>[0]["deps"]>({
          graph: {
            analysis: { graph: { nodes: new Map() } },
            branchNodes: new Set(),
            nodes: new Map(),
            launches: [],
          },
          compensation: {
            trees: skipTrees,
            log: {
              warn: (event: string, text: string, subject: unknown) => {
                skipWarnings.push({ event, text, subject });
              },
            },
            effects: {
              fencedEffects: {
                markUndoBegun: () => Promise.resolve({ mark: UndoMark.AlreadyBegun, begunBy: "b" }),
              },
            },
            isHeld: () => Promise.resolve(false),
          },
        }),
        state: withEntry,
        config: undefined,
      }),
    ).catch((error: unknown) => error);
    expect(skippedRes).toBeDefined();
    expect(skipWarnings).toHaveLength(0);

    // Guards: missing parts, missing effects store, and missing entry effects return undefined
    expect(
      await runInFrame(skipFrame, () =>
        undoSkippedAt({
          node,
          deps: asFixture<Parameters<typeof undoSkippedAt>[0]["deps"]>({
            graph: {},
            compensation: undefined,
          }),
          state: withEntry,
          config: undefined,
        }),
      ),
    ).toBeUndefined();
    expect(
      await runInFrame(skipFrame, () =>
        undoSkippedAt({
          node,
          deps: asFixture<Parameters<typeof undoSkippedAt>[0]["deps"]>({
            graph: {},
            compensation: { effects: undefined },
          }),
          state: withEntry,
          config: undefined,
        }),
      ),
    ).toBeUndefined();
    expect(
      await runInFrame(skipFrame, () =>
        undoSkippedAt({
          node,
          deps: asFixture<Parameters<typeof undoSkippedAt>[0]["deps"]>({
            graph: {},
            compensation: {
              effects: {
                fencedEffects: { markUndoBegun: () => Promise.resolve({ mark: UndoMark.Marked }) },
              },
            },
          }),
          state: asFixture({ ...state, compensations: [entryOf("no-effects")] }),
          config: undefined,
        }),
      ),
    ).toBeUndefined();

    // After keepMixed/keptAsLeft wrote to skipTrees, verify leftKey was persisted and reused without re-marking
    const markSpy = vi.fn(() => Promise.resolve({ mark: UndoMark.Marked }));
    await markEffectsTold({
      trees: skipTrees,
      tree: { tenantId: "acme", rootExecutionId: "root-1" },
    });
    const preLeftStep = asFixture<StepDescriptor>({
      nodeId: "release-room-action",
      visitNumber: 3,
      idempotencyKey: "k-3",
    });
    const preLeftFrame = asFixture<Parameters<typeof runInFrame>[0]>({
      ...frame,
      step: preLeftStep,
    });
    const preLeftOutcome = await runInFrame(preLeftFrame, () =>
      undoSkippedAt({
        node,
        deps: asFixture<Parameters<typeof undoSkippedAt>[0]["deps"]>({
          graph: {
            analysis: { graph: { nodes: new Map() } },
            branchNodes: new Set(),
            nodes: new Map(),
            launches: [],
          },
          compensation: {
            trees: skipTrees,
            effects: { fencedEffects: { markUndoBegun: markSpy } },
            isHeld: () => Promise.resolve(false),
          },
        }),
        state: withEntry,
        config: undefined,
      }),
    );
    expect(preLeftOutcome).toMatchObject({ read: [], undoSkipped: { own: [] } });
    expect(lookedAtBy(preLeftStep)?.skipped?.keys.has("k-1")).toBe(true);
    expect(markSpy).not.toHaveBeenCalled();

    // No compensation config when foreign choice skips silently (uses SILENT_LOG)
    const foreignOnly = entryOf("k-foreign", {
      foreign: { own: [], others: [{ name: "charge", executionId: "e-9" }] },
    });
    const traceEvents: { name?: string; outputs?: unknown; tags?: unknown; metadata?: unknown }[] =
      [];
    const callback = {
      handleChainStart: (
        _chain: unknown,
        _inputs: unknown,
        _runId: string,
        _parent?: string,
        tags?: string[],
        metadata?: Record<string, unknown>,
        _runType?: string,
        name?: string,
      ) => {
        traceEvents.push({ name, tags, metadata });
      },
      handleChainEnd: (outputs: unknown) => {
        traceEvents.push({ outputs });
      },
    };
    const silentOutcome = await runInFrame(skipFrame, () =>
      undoSkippedAt({
        node,
        deps: asFixture<Parameters<typeof undoSkippedAt>[0]["deps"]>({
          graph: {
            analysis: { graph: { nodes: new Map() } },
            branchNodes: new Set(),
            nodes: new Map(),
            launches: [],
          },
          compensation: undefined,
        }),
        state: asFixture({ ...state, compensations: [foreignOnly] }),
        config: asFixture({
          callbacks: [callback],
          tags: ["t-skip"],
          metadata: { m: 1 },
        }),
      }),
    );
    expect(silentOutcome).toMatchObject({
      read: [],
      undoSkipped: { own: [], others: [{ name: "charge", executionId: "e-9" }] },
    });
    expect(traceEvents[0]).toMatchObject({
      name: "undo skipped",
      tags: ["t-skip"],
      metadata: { m: 1 },
    });
    expect(traceEvents[1]?.outputs).toMatchObject({
      own: [],
      others: [{ name: "charge", executionId: "e-9" }],
    });

    const otherExecEntry = entryOf("k-2", {
      effects: { keyed: [{ ...charge, kind: KeyedEffectKind.Call }], besides: [] },
    });
    const skippedOutcome = await runInFrame(skipFrame, () =>
      undoSkippedAt({
        node,
        deps: asFixture<Parameters<typeof undoSkippedAt>[0]["deps"]>({
          graph: {
            analysis: { graph: { nodes: new Map() } },
            branchNodes: new Set(),
            nodes: new Map(),
            launches: [],
          },
          compensation: {
            trees: skipTrees,
            log: {
              warn: (event: string, text: string, subject: unknown) => {
                skipWarnings.push({ event, text, subject });
              },
            },
            effects: {
              outboundCalls: {
                markUndoBegun: () => Promise.resolve({ mark: UndoMark.OtherOwner }),
                findByKey: () =>
                  Promise.resolve({
                    attempt: 2,
                    attemptOwner: `${crypto.randomUUID()}@["other-exec","pay",1]`,
                  }),
              },
            },
          },
        }),
        state: asFixture({ ...state, compensations: [otherExecEntry] }),
        config: undefined,
      }),
    );
    expect(skippedOutcome).toMatchObject({
      read: [],
      undoSkipped: { own: [], others: [{ name: "charge", executionId: "other-exec" }] },
    });
    expect(lookedAtBy(skipStep)?.skipped?.keys.has("k-2")).toBe(true);
    expect(skipWarnings).toHaveLength(1);
    expect(skipWarnings[0]?.event).toBe("compensation.undo-skipped");
    expect(skipWarnings[0]?.text).toContain("release-room-action did not run");
    expect(skipWarnings[0]?.subject).toStrictEqual({ executionId: "root-1", tenantId: "acme" });
  });
});
