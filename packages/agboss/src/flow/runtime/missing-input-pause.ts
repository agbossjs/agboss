import { ValidationError } from "../../core/error-families/effect-errors.js";
import type { ExecutionObserverManager } from "../../core/observer-manager.js";
import { HOLD_MISSING_INPUT_TARGET } from "../../channels/hold-targets.js";
import type { ResolvedAskMissingInput } from "../../application/hold-policy.js";
import type { BudgetMeter } from "../../budgets/execution-budgets.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { Clock } from "../../infrastructure/clock.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import { PauseKind } from "../../infrastructure/pause-record.js";
import type { PauseSeam } from "../../pause/index.js";
import type { FrameSpec } from "../context/frame.js";
import { reportNodeEvent } from "../observers/execution-event.js";
import { shapeLabel } from "../analyse/labels.js";
import type { ResolvedField } from "../analyse/fields.js";
import type { RuntimeGraph, RuntimeNode } from "./graph-model.js";
import { RequiredInputMissingError } from "./hold-errors.js";
import { missingInputValueOf } from "./missing-input-answer.js";
import type { PauseTarget } from "./pause-channel.js";
import { expiryFailureOf, isRunBound, PauseExpirySignal } from "./pause-expiry-failure.js";
import { ChannelSendError, pauseStep, type PauseQuestion, type PauseStepSite } from "./pause.js";
import { ComponentKind, valueIdOf, type ScopeRecords, type ScopeValueRecord } from "./records.js";
import { assertInputPresent, expectedProducersOf } from "./scope.js";
import type { ExecutionStateType } from "./state.js";

/**
 * The ask for a missing required input (#1571, `holdPolicy["required-input-missing"].ask`): where a node's required
 * field has no value the visit does not hold the tree at once but opens a durable pause of the built-in
 * `HoldMissingInputTask` — before the step runs, so no model was called and no effect happened. One pause per missing
 * field, in the order the node declares them, each recorded under its own step key (`…:missing-input:<field>`) before
 * its channel is asked, so a takeover or a resume finds the same pause and never asks twice. An answer is validated as
 * the node's field (`missing-input-answer.ts`) before it is recorded; the visit then goes on with the answered values in
 * its scope. A pause that expires unanswered holds the tree as without an ask (`RequiredInputMissingError`).
 */

/** Where the ask goes and with what: the application's pause seam and the policy of the workflow. */
export interface MissingInputAsk {
  readonly policy: ResolvedAskMissingInput;
  readonly pause: PauseSeam;
  readonly targetOf: (targetName: string) => PauseTarget;
  readonly clock: Clock;
  /** The runtime's clock (a working calendar's timeout runs on it); absent: `clock`. */
  readonly timer?: Clock | undefined;
  readonly log?: FrameworkLog | undefined;
  readonly observer?: ExecutionObserverManager | undefined;
}

/** What a visit needs to ask for the inputs its node lacks. */
export interface MissingInputSite {
  readonly graph: RuntimeGraph;
  readonly node: RuntimeNode;
  readonly state: ExecutionStateType;
  readonly frame: FrameSpec;
  readonly ask: MissingInputAsk | undefined;
  readonly budgets: BudgetMeter;
  readonly signal: AbortSignal | undefined;
}

/** The values the people answered with, as scope records, and what reading their replies cost. */
export interface SuppliedInputs {
  readonly scope: ScopeRecords;
  readonly usage: readonly UsageRecord[];
}

/** Nothing was missing. */
export const NOTHING_SUPPLIED: SuppliedInputs = { scope: {}, usage: [] };

/** Who is recorded as the producer of a value a person supplied. */
export const ASK_PRODUCER = `ask:${HOLD_MISSING_INPUT_TARGET}`;

/** The required fields of the node whose slot holds no value, in the order the node declares them. */
const missingFieldsOf = (node: RuntimeNode, state: ExecutionStateType): readonly ResolvedField[] =>
  node.fields.filter((field) => field.isRequired && state.scope[field.slot] === undefined);

/** The target of the ask as this workflow's policy has it: its channel, its wait and its assignees. */
function askedTarget(ask: MissingInputAsk): PauseTarget {
  const base = ask.targetOf(HOLD_MISSING_INPUT_TARGET);
  const { channel, assignees, timeout } = ask.policy;
  // one listed channel is the target's only one; several (a `@ChannelSelector` of the application) are narrowed to the policy's
  const named = [...base.channels].filter(([, one]) => one.cls === channel);
  const channels = base.channels.size > 1 && named.length > 0 ? new Map(named) : base.channels;
  return {
    ...base,
    channels,
    ...(timeout === undefined ? {} : { timeout }),
    ...(assignees.length === 0 ? {} : { assign: () => Promise.resolve(assignees) }),
  };
}

/** The frame of the pause of one field: the visit's own, its step key naming the field. */
const frameOfField = (frame: FrameSpec, field: ResolvedField): FrameSpec => ({
  ...frame,
  step: Object.freeze({
    ...frame.step,
    idempotencyKey: `${frame.step.idempotencyKey}:missing-input:${field.name}`,
  }),
});

/** The missing field as a pause tells it: ids and names, never a value. */
const questionOf = (site: MissingInputSite, field: ResolvedField): PauseQuestion => ({
  kind: PauseKind.ExternalTask,
  step: site.node.id,
  input: {
    workflow: site.frame.execution.workflow.name,
    node: site.node.id,
    field: field.name,
    slot: field.slot,
    dtoName: shapeLabel(field.shape),
    producers: [...expectedProducersOf(site.graph, field.slot)],
  },
});

/** The error that holds the tree for this field: what the visit threw without an ask. */
const heldFor = (site: MissingInputSite, field: ResolvedField): RequiredInputMissingError =>
  new RequiredInputMissingError({
    node: site.node.id,
    field: field.name,
    producers: expectedProducersOf(site.graph, field.slot),
  });

/**
 * What an ask that failed is to the visit: an expired pause holds the tree (the run's deadline, when it bound the
 * pause, has the final word); a channel that could not be asked, or a decision it gave that does not fit, holds it too —
 * the pause stays, a lift asks again. Anything else (an interrupt, a stop, a fenced holder) passes as it is.
 */
async function failedAsking(
  error: unknown,
  site: MissingInputSite,
  field: ResolvedField,
): Promise<never> {
  if (error instanceof PauseExpirySignal) {
    if (!isRunBound(error.pause, site.frame.execution.deadline?.at)) throw heldFor(site, field);
    await site.budgets.refresh();
    throw expiryFailureOf(error.pause, {
      step: site.node.id,
      stepKind: ComponentKind.ExternalTask,
      state: site.state.usage,
      usage: [],
      path: [...site.state.path, site.node.id],
      budgets: site.budgets,
    });
  }
  if (error instanceof ChannelSendError || error instanceof ValidationError.DtoInvalid)
    throw heldFor(site, field);
  throw error;
}

/** The pause step's site for one field of the ask. */
function stepSiteOf(
  site: MissingInputSite,
  ask: MissingInputAsk,
  field: ResolvedField,
  question: PauseQuestion,
): PauseStepSite {
  return {
    pauses: ask.pause.pauses,
    answers: ask.pause.answers,
    target: askedTarget(ask),
    frame: frameOfField(site.frame, field),
    signal: site.signal,
    clock: ask.clock,
    timer: ask.timer,
    // the answer is the field's own value: validated as its shape before it is recorded
    validate: (decision) => missingInputValueOf(field.shape, decision),
    onSend: () =>
      reportNodeEvent((base) =>
        ask.observer?.onChannelStart({
          ...base,
          name: HOLD_MISSING_INPUT_TARGET,
          input: question.input,
        }),
      ),
    notices: ask.pause.notices,
    log: ask.log,
  };
}

/** One missing field asked: its answer as a scope record, and what reading the reply cost. */
async function suppliedField(
  site: MissingInputSite,
  ask: MissingInputAsk,
  field: ResolvedField,
): Promise<{ readonly record: ScopeValueRecord; readonly usage: readonly UsageRecord[] }> {
  const question = questionOf(site, field);
  const reply = await pauseStep(stepSiteOf(site, ask, field, question), question).catch(
    (error: unknown) => failedAsking(error, site, field),
  );
  await reportNodeEvent((base) =>
    ask.observer?.onChannelEnd({
      ...base,
      name: HOLD_MISSING_INPUT_TARGET,
      output: reply.decision,
    }),
  );
  return {
    record: {
      valueId: valueIdOf(ASK_PRODUCER, site.frame.step.visitNumber, field.slot),
      slot: field.slot,
      producer: ASK_PRODUCER,
      // validated when it was recorded, as the field's shape: the value the scope keeps
      value: reply.decision,
      builtFrom: [],
    },
    usage: reply.usage,
  };
}

/**
 * The values the visit's node lacks, asked of people one after the other, in the node's order. Without an ask (none
 * configured, or the policy off) the first missing field is `RequiredInputMissingError`, as in 0.1.3 (#1552).
 */
export async function suppliedInputsOf(site: MissingInputSite): Promise<SuppliedInputs> {
  const missing = missingFieldsOf(site.node, site.state);
  if (missing.length === 0) return NOTHING_SUPPLIED;
  const { ask } = site;
  if (ask === undefined) {
    assertInputPresent(site.graph, site.node, site.state);
    return NOTHING_SUPPLIED;
  }
  // a holder past its lease asks nobody (a hand-over)
  site.frame.execution.lease?.assertHeld();
  const records: ScopeValueRecord[] = [];
  const usage: UsageRecord[] = [];
  for (const field of missing) {
    const supplied = await suppliedField(site, ask, field);
    records.push(supplied.record);
    usage.push(...supplied.usage);
  }
  return {
    scope: Object.fromEntries(records.map((record) => [record.slot, record])),
    usage,
  };
}
