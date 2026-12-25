import { canonicalDigest } from "../../trust/canonical.js";
import type { NodeOutcome } from "../../flow/runtime/node-runner.js";
import {
  STEP_REPLAY_KEY,
  type StepReplay,
  type StepReplayAt,
} from "../../flow/runtime/step-replay.js";
import type { ToolEvalMode } from "../suite/node-case.js";
import type { EvalReplay, ReplayAsk, ReplayingAttempt } from "./session.js";
import { replayedOrLive } from "./session.js";
import {
  costOf,
  isRecordable,
  retriesOf,
  stepPayloadOf,
  storedStepOf,
  type Stepped,
} from "./step-payload.js";

/**
 * A step of a workflow through the replay cache (#863, decision 142, variant (a)): the `NodeOutcome` of an `@Agent` or a model
 * `@Router`, the way the checkpoint keeps it. It is satisfied from an entry when the case as written, the run's index, the
 * step's place (node, visit, copy, item, quorum group), the node's manifest and the digest of everything the step read are all
 * the same; so one change upstream is a miss for every step below it, and the run `i` of `1..k` never gets the sample of the run
 * `j`. On a hit no model is called and nothing is spent: the cost the live step had is telemetry in the session's decisions. A
 * step is recorded only when it can be written whole and read back the same (`step-payload.ts`): an error or a pause (it threw),
 * approvals or undo entries (a pause script and a rollback must always run live), a suite that calls its tools live, or an
 * outcome that does not survive JSON and the strict shape is run live and never kept — a miss, never silent.
 */

/** Where in a run a step is asked for. */
export interface StepReplayAsk {
  readonly replay: EvalReplay;
  readonly suite: string;
  readonly caseName: string;
  /** 1..k. */
  readonly run: number;
  readonly variantIndex?: number | undefined;
  /** The turn of the case this execution is, from 0: one execution per turn, each with its own visit numbers. */
  readonly turn: number;
  readonly toolEvalMode: ToolEvalMode | undefined;
  /** The names of the tools declared `read-only`: a step in which any other tool ran is never recorded. */
  readonly readOnlyTools: ReadonlySet<string>;
  /** The attempt the step belongs to, when it has boundaries of its own (#884). */
  readonly attempt?: ReplayingAttempt | undefined;
}

/** What the value is keyed by; one execution per turn, so the turn is part of what the step read. */
const keyPartsOf = (
  ask: StepReplayAsk,
  at: StepReplayAt,
  identity: string,
  read: string,
): NonNullable<ReplayAsk<Stepped>["keyParts"]> => ({
  kind: "step",
  suite: ask.suite,
  caseName: ask.caseName,
  caseIdentity: identity,
  judge: null,
  artifacts: null,
  node: at.node,
  stepInputDigest: canonicalDigest({ read, turn: ask.turn }),
  runIndex: ask.run,
  variantIndex: ask.variantIndex ?? null,
  visitNumber: at.visitNumber,
  copyNumber: at.copyNumber,
  itemIndex: at.itemIndex,
  quorumGroup: at.quorumGroup,
});

/** The decision's place: the node and where it ran. */
const placeOf = (ask: StepReplayAsk, at: StepReplayAt): ReplayAsk<Stepped>["decision"] => ({
  kind: "step",
  suite: ask.suite,
  caseName: ask.caseName,
  run: ask.run,
  node: at.node,
  visit: at.visitNumber,
  copy: at.copyNumber,
  ...(at.itemIndex === null ? {} : { item: at.itemIndex }),
});

/** The outcome of the step: replayed from a fresh entry, else `live()`'s, recorded when it is worth it. */
async function stepThroughReplay(
  ask: StepReplayAsk,
  at: StepReplayAt,
  live: () => Promise<NodeOutcome>,
): Promise<NodeOutcome> {
  const { replay } = ask;
  const identity = replay.caseIdentityOf(ask.suite, ask.caseName);
  const { stepInputDigest } = at;
  const answered = ask.attempt?.answered();
  // what cannot be keyed — a case with no identity, a step that read what the canonical form cannot say — is never replayed
  const isKeyed = identity !== undefined && stepInputDigest !== null;
  const ran = async (): Promise<Stepped> => {
    const startedAt = replay.now().getTime();
    const outcome = await live();
    const latencyMs = Math.max(0, replay.now().getTime() - startedAt);
    return { outcome, ...costOf(outcome), latencyMs, retries: retriesOf(outcome) };
  };
  const done = await replayedOrLive(
    replay,
    {
      keyParts: isKeyed ? keyPartsOf(ask, at, identity, stepInputDigest) : undefined,
      manifest: isKeyed ? replay.manifestOfStep(ask.suite, at.node) : undefined,
      decision: placeOf(ask, at),
      // a recorded step is a live one: an entry that says it was replayed was not written by this code
      payloadOf: storedStepOf,
      costOf: (value) => ({
        usd: value.usd,
        tokens: value.tokens,
        latencyMs: value.latencyMs,
        retries: value.retries,
      }),
      isRecordable: (value) =>
        ask.attempt?.answered() === answered &&
        isRecordable(value, ask.toolEvalMode, ask.readOnlyTools),
      recordOf: stepPayloadOf,
      attempt: ask.attempt,
    },
    ran,
  );
  return done.value.outcome;
}

/** The hook a run's execution is handed: its steps go through the replay cache. */
export const stepReplayHookOf = (ask: StepReplayAsk): StepReplay => ({
  run: (at, live) => stepThroughReplay(ask, at, live),
});

/** What an execution's options carry for its steps' replay: the hook, in LangGraph's `configurable`. */
export const stepReplayConfigurableOf = (
  ask: StepReplayAsk,
): Readonly<Record<string, unknown>> => ({
  [STEP_REPLAY_KEY]: stepReplayHookOf(ask),
});
