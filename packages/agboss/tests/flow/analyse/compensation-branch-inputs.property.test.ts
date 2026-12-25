import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { Text } from "../../../src/dto/index.js";
import type { DtoClass } from "../../../src/dto/types.js";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { Action } from "../../../src/flow/decorators/action.js";
import {
  declarationOf,
  type InputFieldShape,
  type InputFields,
} from "../../../src/flow/decorators/declaration.js";
import { DecidedBy, Router } from "../../../src/flow/decorators/router.js";
import { Workflow, type WorkflowOptions } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import {
  listOf,
  optional,
  Wrapper,
  type ListWrapper,
  type ValueShape,
} from "../../../src/flow/dto-wrappers.js";
import { entriesOfVisit } from "../../../src/flow/runtime/compensation/visit-entries.js";
import {
  bareRecordOf,
  ComponentKind,
  type ScopeRecords,
} from "../../../src/flow/runtime/records.js";
import { assertInputPresent } from "../../../src/flow/runtime/scope.js";
import { Ttl } from "../../../src/index.js";
import { FencedEffectRepository } from "../../../src/infrastructure/fenced-effect.repository.js";
import { days, seconds } from "../../../src/units/index.js";
import { onStart, skip, toAction, toFinish, toRouter } from "../fixtures/paths.js";

/**
 * #1927 property test: 500 generated valid workflows with undoable launch branches.
 * - Oracle model: self-contained string-slot model (no imports from `flow/analyse/slices.ts`,
 *   `flow-graph.ts`, or `scope.ts`) covering `inParallel`, repeated branches, `forEachItem`,
 *   optional start inputs, single/list/polymorphic outputs, `skip()`, `chooseMany`, and an outer
 *   `.join().onError(...)` producing `SlotStatus.Maybe`.
 * - Runtime sample: for 30 generated workflows, executes the real `entriesOfVisit` +
 *   `assertInputPresent` over concrete scope snapshots and verifies exact agreement with the rule.
 */

class ADto {
  @Text({ prompt: "a" })
  a!: string;
}
class BDto {
  @Text({ prompt: "b" })
  b!: string;
}
class CDto {
  @Text({ prompt: "c" })
  c!: string;
}
class DDto {
  @Text({ prompt: "d" })
  d!: string;
}
class OuterJoinError extends Error {
  override name = "OuterJoinError";
}

const DTOS: readonly DtoClass[] = [ADto, BDto, CDto, DDto];
const DTO_NAMES = ["ADto", "BDto", "CDto", "DDto"] as const;
const dto = (i: number): DtoClass => DTOS[i % DTOS.length] ?? ADto;
const dtoName = (i: number): string => DTO_NAMES[i % DTO_NAMES.length] ?? "ADto";
const dtoField = (i: number): Record<string, string> => {
  const keys = ["a", "b", "c", "d"] as const;
  return { [keys[i % 4] ?? "a"]: "x" };
};
const sortEn = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

type BranchOutput = DtoClass | ListWrapper;
type OutSpec =
  | { readonly kind: "none" }
  | { readonly kind: "dto"; readonly i: number }
  | { readonly kind: "list"; readonly i: number }
  | { readonly kind: "poly"; readonly i: number; readonly j: number };

interface StartDtoSpec {
  readonly i: number;
  readonly optional: boolean;
}
interface FieldSpec {
  readonly kind: "dto" | "list";
  readonly i: number;
  readonly optional: boolean;
  readonly poly?: number | undefined;
}
interface GraphSpec {
  readonly form: "in-parallel" | "repeat" | "for-each-item";
  readonly startDtos: readonly StartDtoSpec[];
  readonly outerFailedJoin: boolean;
  readonly outerOut: number;
  readonly preOut: OutSpec;
  readonly branchOut: OutSpec;
  readonly siblingOut: OutSpec;
  readonly afterOut: OutSpec;
  readonly undoFields: readonly FieldSpec[];
  readonly skipBranch: boolean;
  readonly routerChooses: boolean;
}

const outArb: fc.Arbitrary<OutSpec> = fc.oneof(
  fc.constant<OutSpec>({ kind: "none" }),
  fc.integer({ min: 0, max: 3 }).map((i): OutSpec => ({ kind: "dto", i })),
  fc.integer({ min: 0, max: 3 }).map((i): OutSpec => ({ kind: "list", i })),
  fc
    .tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 3 }))
    .map(([i, d]): OutSpec => ({ kind: "poly", i, j: (i + d) % 4 })),
);
const startDtoArb: fc.Arbitrary<readonly StartDtoSpec[]> = fc
  .uniqueArray(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 2 })
  .chain((indices) =>
    fc
      .array(fc.boolean(), { minLength: indices.length, maxLength: indices.length })
      .map((opts) => indices.map((i, idx): StartDtoSpec => ({ i, optional: opts[idx] === true }))),
  );
const fieldArb: fc.Arbitrary<FieldSpec> = fc.record({
  kind: fc.constantFrom<"dto" | "list">("dto", "list"),
  i: fc.integer({ min: 0, max: 3 }),
  optional: fc.boolean(),
  poly: fc.oneof(fc.constant(undefined), fc.integer({ min: 1, max: 3 })),
});
const graphArb: fc.Arbitrary<GraphSpec> = fc.record({
  form: fc.constantFrom<"in-parallel" | "repeat" | "for-each-item">(
    "in-parallel",
    "repeat",
    "for-each-item",
  ),
  startDtos: startDtoArb,
  outerFailedJoin: fc.boolean(),
  outerOut: fc.integer({ min: 0, max: 3 }),
  preOut: outArb,
  branchOut: outArb,
  siblingOut: outArb,
  afterOut: outArb,
  undoFields: fc.array(fieldArb, { minLength: 1, maxLength: 3 }),
  skipBranch: fc.boolean(),
  routerChooses: fc.boolean(),
});

/** Self-contained slot keys (no `flow/analyse/*` imports). */
function outSlots(spec: OutSpec): readonly string[] {
  switch (spec.kind) {
    case "none":
      return [];
    case "dto":
      return [dtoName(spec.i)];
    case "list":
      return [`list:${dtoName(spec.i)}`];
    case "poly": {
      const [first = "", second = ""] = [dtoName(spec.i), dtoName(spec.j)].sort(sortEn);
      return [`list:oneOf(${first},${second})`, `list:${first}`, `list:${second}`];
    }
  }
}

function fieldSlotKey(spec: FieldSpec): string {
  if (spec.kind === "dto") return dtoName(spec.i);
  if (spec.poly === undefined) return `list:${dtoName(spec.i)}`;
  const pair = [dtoName(spec.i), dtoName((spec.i + spec.poly) % 4)].sort(sortEn);
  return `list:oneOf(${pair.join(",")})`;
}

function outputShapeOf(spec: OutSpec): BranchOutput | undefined {
  switch (spec.kind) {
    case "none":
      return undefined;
    case "dto":
      return dto(spec.i);
    case "list":
      return listOf(dto(spec.i));
    case "poly":
      return listOf(dto(spec.i), dto(spec.j));
  }
}

function fieldShapeOf(spec: FieldSpec): InputFieldShape {
  const base =
    spec.kind === "dto"
      ? dto(spec.i)
      : spec.poly === undefined
        ? listOf(dto(spec.i))
        : listOf(dto(spec.i), dto((spec.i + spec.poly) % 4));
  return spec.optional ? optional(base) : base;
}

function uniqueUndoFields(specs: readonly FieldSpec[]) {
  const bySlot = new Map<
    string,
    { name: string; slot: string; shape: InputFieldShape; required: boolean }
  >();
  specs.forEach((spec, index) => {
    const slot = fieldSlotKey(spec);
    if (!bySlot.has(slot)) {
      bySlot.set(slot, {
        name: `u${String(index)}`,
        slot,
        shape: fieldShapeOf(spec),
        required: !spec.optional,
      });
    }
  });
  return [...bySlot.values()];
}

function startSlotSets(spec: GraphSpec): readonly ReadonlySet<string>[] {
  if (spec.form === "for-each-item") {
    const item = dtoName(spec.startDtos[0]?.i ?? 0);
    return [new Set([`list:${item}`, item])];
  }
  return spec.startDtos.reduce<readonly ReadonlySet<string>[]>(
    (acc, entry) => {
      const slot = dtoName(entry.i);
      return entry.optional
        ? acc.flatMap((s) => [s, new Set([...s, slot])])
        : acc.map((s) => new Set([...s, slot]));
    },
    [new Set()],
  );
}

/** Reachable slot sets right after the branch (matching runtime `branchStateOf` + `scopeAfter`). */
function modelAfterScopes(spec: GraphSpec): readonly ReadonlySet<string>[] {
  let scopes = startSlotSets(spec);
  if (spec.form !== "for-each-item" && spec.outerFailedJoin) {
    // An outer `.join().onError(...)` leaves its non-list branch output absent on some runs.
    const maybeSlot = dtoName(spec.outerOut);
    scopes = scopes.flatMap((s) => (s.has(maybeSlot) ? [s] : [s, new Set([...s, maybeSlot])]));
  }
  if (spec.form !== "for-each-item") {
    const pre = outSlots(spec.preOut);
    scopes = scopes.map((s) => new Set([...s, ...pre]));
  }
  const own = outSlots(spec.branchOut);
  return scopes.map((s) => new Set([...s, ...own]));
}

function concreteOutputValue(spec: OutSpec): { value: unknown; variant?: string } | undefined {
  switch (spec.kind) {
    case "none":
      return undefined;
    case "dto":
      return { value: dtoField(spec.i) };
    case "list":
      return { value: [dtoField(spec.i)] };
    case "poly":
      return {
        value: [
          { variant: dtoName(spec.i), value: dtoField(spec.i) },
          { variant: dtoName(spec.j), value: dtoField(spec.j) },
        ],
      };
  }
}

function scopeRecordOf(slot: string): ScopeRecords[string] {
  return { valueId: `p:1/${slot}`, slot, producer: "p", value: {}, builtFrom: [] };
}

class Noop {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}
const DO = {
  timeout: seconds(30),
  description: "d",
  effect: "at-least-once",
  reason: "test",
} as const;
const UNDO = {
  timeout: seconds(30),
  description: "u",
  effect: "idempotent",
  deps: [FencedEffectRepository],
} as const;
const withOutput = (name: string, output: BranchOutput | undefined) => ({
  ...DO,
  name,
  input: {},
  ...(output === undefined ? {} : { output }),
});

/** Runs the real runtime `entriesOfVisit` + `assertInputPresent` over every reachable snapshot. */
function runtimeCanMiss(
  spec: GraphSpec,
  branchClass: typeof Noop,
  branchName: string,
  fields: ReturnType<typeof uniqueUndoFields>,
): boolean {
  const decl = declarationOf(branchClass);
  if (decl?.kind !== ComponentKind.Action) throw new Error("expected action");
  const node = {
    id: branchName as import("../../../src/flow/registry.js").ComponentName,
    kind: ComponentKind.Action as const,
    component: branchClass,
    declaration: decl,
    fields: [],
    exits: { cases: new Map(), routes: new Map(), errors: [], launches: new Map() },
  };
  const frame = {
    execution: {
      executionId: "exec-1",
      tenant: { tenantId: "t" },
      root: { executionId: "exec-1" },
      signal: new AbortController().signal,
      workflow: { name: "w", version: "1", configHash: "h" },
    },
    step: {
      component: { type: branchClass, ...bareRecordOf(branchName, ComponentKind.Action) },
      nodeId: branchName,
      visitNumber: 1,
      idempotencyKey: `exec-1:${branchName}:1`,
      callId: undefined,
      itemIndex: undefined,
      copyNumber: 1,
      toolLoopIteration: undefined,
      validationAttempts: 0,
    },
  } as never;
  const now = new Date("2026-12-24T00:00:00.000Z");
  const branchVal = concreteOutputValue(spec.branchOut);
  const dtos = new Map(DTOS.map((cls) => [cls.name, cls]));
  const undoFields = fields.map((f) => ({
    name: f.name,
    label: f.name,
    shape: f.shape,
    slot: f.slot as never,
    isRequired: f.required,
    isList: typeof f.shape === "object" && "kind" in f.shape && f.shape.kind === Wrapper.List,
    isPassThrough: false,
  }));
  // Pre-branch scopes (before `branchOut`, which `entriesOfVisit` writes itself).
  let beforeScopes = startSlotSets(spec);
  if (spec.form !== "for-each-item" && spec.outerFailedJoin) {
    const maybeSlot = dtoName(spec.outerOut);
    beforeScopes = beforeScopes.flatMap((s) =>
      s.has(maybeSlot) ? [s] : [s, new Set([...s, maybeSlot])],
    );
  }
  if (spec.form !== "for-each-item") {
    const pre = outSlots(spec.preOut);
    beforeScopes = beforeScopes.map((s) => new Set([...s, ...pre]));
  }
  return beforeScopes.some((slotSet) => {
    const scope: ScopeRecords = Object.fromEntries([...slotSet].map((s) => [s, scopeRecordOf(s)]));
    const [entry] = entriesOfVisit({
      node,
      entries: [],
      frame,
      scope,
      branch: { launchId: "l-1", branchIndex: 0, value: branchVal, dtos },
      startedAt: now,
      endedAt: now,
    });
    const view = { scope: entry?.input ?? {}, outdatedValues: [] };
    try {
      assertInputPresent(
        { nodes: new Map([[node.id, node]]) },
        { id: "undo", fields: undoFields },
        view,
      );
      return false;
    } catch {
      return true;
    }
  });
}

let seq = 0;
function checkGenerated(spec: GraphSpec, checkRuntime: boolean) {
  seq += 1;
  const id = String(seq);
  const fields = uniqueUndoFields(spec.undoFields);
  const undoInput: InputFields = Object.fromEntries(fields.map((f) => [f.name, f.shape]));
  const branchName = `branch-${id}-action`;
  const listDto: ListWrapper = listOf(dto(spec.startDtos[0]?.i ?? 0));
  const startInput: Readonly<Record<string, ValueShape>> =
    spec.form === "for-each-item"
      ? { items: listDto }
      : Object.fromEntries(
          spec.startDtos.map((entry, idx) => [
            `s${String(idx)}`,
            entry.optional ? optional(dto(entry.i)) : dto(entry.i),
          ]),
        );

  @WorkflowStart({ name: `gen-${id}-workflow-start`, description: "s", input: startInput })
  class GenStart {}
  @WorkflowFinish({ name: `gen-${id}-workflow-finish`, description: "f", output: dto(0) })
  class GenFinish {}
  @Action({ ...UNDO, name: `undo-${id}-action`, input: undoInput })
  class GenUndo extends Noop {}
  @Action(withOutput(`outer-${id}-action`, dto(spec.outerOut)))
  class GenOuter extends Noop {}
  @Action(withOutput(`outer-fail-${id}-action`, undefined))
  class GenOuterFail extends Noop {}
  @Action(withOutput(`pre-${id}-action`, outputShapeOf(spec.preOut)))
  class GenPre extends Noop {}
  @Action({ ...withOutput(branchName, outputShapeOf(spec.branchOut)), compensateWith: GenUndo })
  class GenBranch extends Noop {}
  @Action(withOutput(`sib-${id}-action`, outputShapeOf(spec.siblingOut)))
  class GenSibling extends Noop {}
  @Action(withOutput(`after-${id}-action`, outputShapeOf(spec.afterOut)))
  class GenAfter extends Noop {}
  @Router({
    name: `pick-${id}-router`,
    description: "r",
    decidedBy: DecidedBy.Code,
    input: {},
    routes: [GenBranch, GenSibling],
  })
  class GenRouter {
    route() {
      return [GenBranch];
    }
  }

  const branchStep = spec.skipBranch
    ? toAction(GenBranch).onError(StepError, skip())
    : toAction(GenBranch);
  const attachInner = (from: ReturnType<typeof toAction>) =>
    spec.form === "repeat"
      ? from.inParallel([branchStep, branchStep])
      : spec.routerChooses
        ? from.inParallel([toRouter(GenRouter).chooseMany([branchStep, toAction(GenSibling)])])
        : from.inParallel([branchStep, toAction(GenSibling)]);

  const finalFlow: WorkflowOptions["flow"] =
    spec.form === "for-each-item"
      ? [
          onStart(GenStart)
            .forEachItem(branchStep, { maxItems: 5 })
            .join()
            .toAction(GenAfter)
            .toFinish(GenFinish),
        ]
      : spec.outerFailedJoin
        ? [
            onStart(GenStart)
              .inParallel([toAction(GenOuter), toAction(GenOuterFail)])
              .join()
              .onError(
                OuterJoinError,
                attachInner(toAction(GenPre)).join().toAction(GenAfter).toFinish(GenFinish),
              )
              .toFinish(GenFinish),
          ]
        : [
            (spec.form === "repeat"
              ? onStart(GenStart).toAction(GenPre).inParallel([branchStep, branchStep])
              : spec.routerChooses
                ? onStart(GenStart)
                    .toAction(GenPre)
                    .inParallel([
                      toRouter(GenRouter).chooseMany([branchStep, toAction(GenSibling)]),
                    ])
                : onStart(GenStart)
                    .toAction(GenPre)
                    .inParallel([branchStep, toAction(GenSibling)])
            )
              .join()
              .toAction(GenAfter)
              .toFinish(GenFinish),
          ];

  @Workflow({
    name: `gen-${id}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: finalFlow,
  })
  class GenWorkflow {}

  const errors = checkWorkflow(GenWorkflow).errors.filter(
    ({ code }) => code === "action.invalid-compensator-input",
  );
  const afterScopes = modelAfterScopes(spec);
  const expected = fields.some(
    (f) => f.required && afterScopes.some((slots) => !slots.has(f.slot)),
  );
  const runtimeExpected = checkRuntime
    ? runtimeCanMiss(spec, GenBranch, branchName, fields)
    : undefined;
  return { reported: errors.length > 0, expected, runtimeExpected, errors };
}

describe("#1927 oracle: generated workflows with undoable launch branches", () => {
  it("refuses exactly the cases where the runtime model (and a 30-flow runtime sample) can lack a required undo input (500 graphs)", () => {
    let sampled = 0;
    fc.assert(
      fc.property(graphArb, (spec) => {
        const shouldSample = sampled < 30;
        if (shouldSample) sampled += 1;
        const { reported, expected, runtimeExpected, errors } = checkGenerated(spec, shouldSample);
        expect(reported).toBe(expected);
        if (runtimeExpected !== undefined) expect(reported).toBe(runtimeExpected);
        if (reported) expect(errors.every((e) => e.message.includes("branch-"))).toBe(true);
      }),
      { numRuns: 500, seed: 1927 },
    );
    expect(sampled).toBe(30);
  });
});
