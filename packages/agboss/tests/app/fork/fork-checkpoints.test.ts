/**
 * #1621 AC1 — the rebuilt state against the runtime's own: every checkpoint a run writes is taken as it is written, and the
 * state before each visit a fork can start from is the one the runtime had there, for every counter and value. The numbers are
 * the runtime's, never typed in here.
 */
import { afterAll, beforeEach, describe, expect, vi } from "vitest";
import { addressableVisits, targetText } from "../../../src/app/fork-visits.js";
import { rehydrate } from "../../../src/app/fork-rehydrate.js";
import type { ForkSource } from "../../../src/app/fork-types.js";
import type { Class } from "../../../src/components/injection.js";
import type { ExecutionStateType } from "../../../src/flow/runtime/state.js";
import { InMemoryCheckpointSaver } from "../../../src/infrastructure/in-memory-checkpoint-saver.js";
import { testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import {
  FanOutApplication,
  FanOutWorkflow,
  ItemsWorkflowStart,
} from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { graphOf, sourceOf } from "./fork-source.js";
import {
  CopyRoundsStart,
  CopyRoundsWorkflow,
  ForkPathsApplication,
  LaunchRoundsStart,
  LaunchRoundsWorkflow,
  LimitRoundsStart,
  LimitRoundsWorkflow,
  MissedRoundsStart,
  MissedRoundsWorkflow,
  OverRoundsStart,
  OverRoundsWorkflow,
  SideRoundsStart,
  SideRoundsWorkflow,
  UndoRoundsStart,
  UndoRoundsWorkflow,
} from "./fork-paths.fixture.js";

/** As a store keeps it: plain JSON, no class of a DTO. */
const asKept = <TValue>(value: TValue): TValue => JSON.parse(JSON.stringify(value)) as TValue;

const put = vi.spyOn(InMemoryCheckpointSaver.prototype, "put");
beforeEach(() => {
  put.mockClear();
});
afterAll(() => {
  put.mockRestore();
});

/** Every state the runtime has checkpointed so far, oldest first. */
const written = (): Partial<ExecutionStateType>[] =>
  put.mock.calls.map(([, { channel_values }]) => asKept(channel_values));

/** What the runtime held once `steps` visits had ended and no launch was in flight. */
function runtimeStateAfter(steps: number): Partial<ExecutionStateType> {
  const found = written().findLast(
    (one) => (one.stepRecords ?? []).length === steps && (one.launch ?? null) === null,
  );
  if (found === undefined) throw new Error(`no checkpoint after ${String(steps)} steps`);
  return found;
}

/** The counters and values both sides have; the undos a side path owes need the open entries, which no record keeps. */
const comparable = (state: Partial<ExecutionStateType>) => ({
  scope: state.scope ?? {},
  outdatedValues: state.outdatedValues ?? [],
  path: state.path ?? [],
  visits: state.visits ?? {},
  steps: state.steps ?? 0,
  lastError: state.lastError ?? null,
  sidePath: state.sidePath == null ? null : { ...state.sidePath, owed: [] },
  handledErrors: state.handledErrors ?? [],
});

type Run = Pick<WorkflowFixtures, "app">;

async function sourceFrom(
  { app }: Run,
  start: { readonly type: Class; readonly name: string; readonly input: unknown },
): Promise<ForkSource> {
  const { record } = await execute(app, start.type, start.input, { includeRecord: true });
  if (record === undefined) throw new Error("no record");
  return sourceOf(record, start);
}

/** Compares every visit of `source`; the visits compared, so that a test says none was left out. */
function expectAsTheRuntime(source: ForkSource, workflow: Class): readonly string[] {
  const graph = graphOf(workflow);
  const visits = addressableVisits(source, graph);
  for (const visit of visits) {
    const state = rehydrate(source, graph, targetText(visit));
    const { path, scope, outdatedValues, visits: counts } = state;
    const { steps, lastError, sidePath, handledErrors } = state;
    const rebuilt = {
      ...{ path: [...path], scope, outdatedValues: [...outdatedValues], visits: counts },
      ...{ steps, lastError, sidePath, handledErrors: [...handledErrors] },
    };
    expect(asKept({ at: targetText(visit), ...rebuilt })).toEqual({
      at: targetText(visit),
      ...comparable(visit.index === 0 ? {} : runtimeStateAfter(visit.index)),
    });
  }
  return visits.map(targetText);
}

const ROUNDS = { rounds: 2 };

describe("#1621 AC1: the state before every visit is the runtime's", () => {
  const paths = testWith(ForkPathsApplication);
  const fan = testWith(FanOutApplication);

  paths(
    "a side path of two steps carries its failure to the second and the finish",
    async ({ app }) => {
      const start = { type: SideRoundsStart, name: "side-rounds-workflow-start", input: ROUNDS };
      const source = await sourceFrom({ app }, start);

      expect(expectAsTheRuntime(source, SideRoundsWorkflow)).toEqual([
        "side-rounds-workflow-start:1",
        "breaks-action:1",
        "first-aid-action:1",
        "second-aid-action:1",
        "rounds-side-workflow-finish:1",
      ]);
    },
  );

  paths(
    "a loop of actions and routers up to its limit, and the reaction the limit never counts",
    async ({ app }) => {
      const start = { type: LimitRoundsStart, name: "limit-rounds-workflow-start", input: ROUNDS };
      const source = await sourceFrom({ app }, start);

      const visits = expectAsTheRuntime(source, LimitRoundsWorkflow);

      expect(visits).toContain("second-aid-action:1");
      expect(runtimeStateAfter(source.steps.length).steps).toBe(7);
    },
  );

  paths("a launch per item in a loop is one visit of its node each round", async ({ app }) => {
    const start = { type: LaunchRoundsStart, name: "launch-rounds-workflow-start", input: ROUNDS };
    const source = await sourceFrom({ app }, start);

    const visits = expectAsTheRuntime(source, LaunchRoundsWorkflow);

    expect(visits).toContain("round-action:2");
    expect(runtimeStateAfter(source.steps.length).visits?.["piece-action"]).toBe(2);
  });

  paths("a quorum of copies counts once and keeps the value it took", async ({ app }) => {
    const start = { type: CopyRoundsStart, name: "copy-rounds-workflow-start", input: ROUNDS };
    const source = await sourceFrom({ app }, start);

    expect(expectAsTheRuntime(source, CopyRoundsWorkflow)).toContain("copies-done-action:1");
  });

  fan("a finished launch, and one whose failed item took the side path", async ({ app }) => {
    for (const outcome of ["ok", "fail"]) {
      put.mockClear();
      const input = [
        { name: "a", delay: 1, outcome: "ok" },
        { name: "b", delay: 1, outcome },
      ];
      const start = { type: ItemsWorkflowStart, name: "items-workflow-start", input };
      const visits = expectAsTheRuntime(await sourceFrom({ app }, start), FanOutWorkflow);

      expect(visits).toContain(outcome === "ok" ? "summary-action:1" : "items-failed-action:1");
    }
  });

  paths("an undo that ran on its side path is no step of the limit", async ({ app }) => {
    const start = { type: UndoRoundsStart, name: "undo-rounds-workflow-start", input: ROUNDS };
    const source = await sourceFrom({ app }, start);

    expect(expectAsTheRuntime(source, UndoRoundsWorkflow)).toContain("second-aid-action:1");
    expect(source.compensations).toHaveLength(1);
  });

  paths("a list over its limit fails its launch with an error no step has", async ({ app }) => {
    const start = { type: OverRoundsStart, name: "over-rounds-workflow-start", input: ROUNDS };
    const source = await sourceFrom({ app }, start);

    expect(expectAsTheRuntime(source, OverRoundsWorkflow)).toEqual([
      "over-rounds-workflow-start:1",
      "deal-action:1",
    ]);
  });

  paths(
    "a launch that failed with an error no step has: the steps after it are no visit to fork from",
    async ({ app }) => {
      const start = {
        type: MissedRoundsStart,
        name: "missed-rounds-workflow-start",
        input: ROUNDS,
      };
      const source = await sourceFrom({ app }, start);

      expect(source.steps.map((one) => one.step.nodeId)).toContain("second-aid-action");
      expect(expectAsTheRuntime(source, MissedRoundsWorkflow)).toEqual([
        "missed-rounds-workflow-start:1",
      ]);
    },
  );
});
