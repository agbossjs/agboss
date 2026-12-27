import { SimulationError } from "../core/error-families/simulation-errors.js";
import { shadowCallsOf } from "../eval/shadow/shadow-calls.js";
import {
  ShadowCassette,
  ShadowProjection,
  type ShadowAnswer,
} from "../eval/shadow/shadow-cassette.js";
import { ShadowBoundary, type ShadowBoundaryMiss } from "../eval/shadow/shadow-kinds.js";
import { withShadowNetworkBlock } from "../eval/shadow/shadow-network.js";
import { inShadowScope } from "../eval/shadow/shadow-scope.js";
import { ShadowTripwire } from "../eval/shadow/shadow-tripwire.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import { ToolRefusal } from "../tools/index.js";
import type { DryRunReplay, ReplayBoundary, ReplayedCall } from "./dry-run-scope.js";
import { isOpaque } from "./fork-surrogates.js";
import type { ForkBoundaryMode, ForkRehydrated } from "./fork-types.js";

/**
 * The source's own answers in a fork (#1621, `boundaryMode`): the calls its steps made from the step the fork starts at
 * on, each given again to the first call of the same component with the very same input. Another input has no kept
 * answer — an overridden prompt that asks another question is never told the old one's. A call that failed is kept for
 * a frozen fork only: a fork that can still run it runs it again. The very same is compared as it is, in no masked domain:
 * a kept input a mask hid without a digest answers none, and so does a search that does not say its `topK`, scope and filter
 * (a record of 0.1.3). A search keeps no visit, so one before the step answers its like after it, and no other.
 */

const BOUNDARIES: Readonly<Record<ReplayBoundary, ShadowBoundary>> = {
  tool: ShadowBoundary.Tool,
  action: ShadowBoundary.Action,
  rag: ShadowBoundary.Rag,
  mcp: ShadowBoundary.Mcp,
  a2a: ShadowBoundary.A2A,
};

/** The record with the calls its steps before the fork made left out: the fork runs none of those steps. */
function fromStep(record: ExecutionHistoryRecord, state: ForkRehydrated): ExecutionHistoryRecord {
  const done = new Set(
    record.steps
      .slice(0, state.target.index)
      .map(({ step }) => `${step.nodeId}:${String(step.visitNumber)}`),
  );
  const isAfter = ({ step }: { readonly step: { nodeId: string; visitNumber: number } }): boolean =>
    !done.has(`${step.nodeId}:${String(step.visitNumber)}`);
  return {
    ...record,
    toolCalls: record.toolCalls.filter(isAfter),
    // a record of 0.1.3 kept none: with no input to compare, none is replayed
    actionCalls: (record.actionCalls ?? []).filter(isAfter),
    a2aCalls: (record.a2aCalls ?? []).filter(isAfter),
    children: record.children.filter((child) => !done.has(launcherOf(child.launchedBy))),
  };
}

const launcherOf = (launch: { readonly nodeId: string; readonly visitNumber: number }): string =>
  `${launch.nodeId}:${String(launch.visitNumber)}`;

/** A kept answer as a call gives it. */
function given(answer: ShadowAnswer): { readonly value: unknown } {
  if (answer.kind === "returns") return { value: answer.value };
  if (answer.kind === "refuses") return { value: ToolRefusal.of({ reason: answer.reason }) };
  throw new Error(`the kept call failed (${answer.code})`);
}

const frozenMiss = ({ boundary, name }: ShadowBoundaryMiss): SimulationError.Refused =>
  new SimulationError.Refused({
    message: `fork: boundaries are frozen and the source kept no answer for ${boundary} "${name}" with this input — nothing was called; give it a mock, or fork with boundaryMode: "replay-then-live"`,
    seam: `fork.${boundary}`,
  });

/** The kept answers of one fork, and how many of its calls they answered. */
export class ForkReplay implements DryRunReplay {
  readonly #cassette: ShadowCassette;
  readonly #tripwire = new ShadowTripwire();
  #hits = 0;
  #misses = 0;

  constructor(
    record: ExecutionHistoryRecord,
    state: ForkRehydrated,
    private readonly isFrozen: boolean,
  ) {
    const calls = shadowCallsOf(fromStep(record, state)).filter(
      (call) => (isFrozen || call.answer.kind !== "fails") && !isOpaque(call.input),
    );
    // no text and no field is masked for the comparison: two values a mask shows as one are two calls
    // Stryker disable next-line StringLiteral: fieldKey only hashes both sides identically when a shape is passed, and ForkReplay never passes a shape
    this.#cassette = new ShadowCassette(calls, this.#tripwire, new ShadowProjection(""));
  }

  get counts(): { readonly hits: number; readonly misses: number } {
    return { hits: this.#hits, misses: this.#misses };
  }

  answerTo = (call: ReplayedCall): Promise<{ readonly value: unknown } | undefined> => {
    const boundary = BOUNDARIES[call.boundary];
    const { name, input, options } = call;
    const answer = this.#cassette.find(boundary, name, input, { options });
    if (answer !== undefined) {
      this.#hits += 1;
      return Promise.resolve().then(() => given(answer));
    }
    this.#misses += 1;
    if (!this.isFrozen) return Promise.resolve(undefined);
    this.#tripwire.trip({ boundary, name });
    return Promise.reject(frozenMiss({ boundary, name }));
  };

  /** Runs the fork; a frozen one with every request but a model's blocked, and a miss its code swallowed still ends it. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (!this.isFrozen) return work();
    const scope = { cassette: this.#cassette, tripwire: this.#tripwire };
    const ran = await withShadowNetworkBlock(() => inShadowScope(scope, work)).catch(
      (error: unknown) => {
        const miss = this.#tripwire.first;
        throw miss === undefined ? error : frozenMiss(miss);
      },
    );
    const miss = this.#tripwire.first;
    if (miss !== undefined) throw frozenMiss(miss);
    return ran;
  }
}

/** The replay a request asks for; none under `"live"`. */
export const forkReplayOf = (
  mode: ForkBoundaryMode,
  record: ExecutionHistoryRecord,
  state: ForkRehydrated,
): ForkReplay | undefined =>
  mode === "live" ? undefined : new ForkReplay(record, state, mode === "frozen");
