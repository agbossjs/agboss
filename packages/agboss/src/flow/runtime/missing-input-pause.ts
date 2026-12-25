import { ValidationError } from "../../core/error-families/effect-errors.js";
import type { ExecutionObserverManager } from "../../core/observer-manager.js";
import {
  HOLD_MISSING_INPUT_PRODUCER,
  HOLD_MISSING_INPUT_TARGET,
} from "../../channels/hold-targets.js";
import { descriptionOf, expectedReplyOf } from "../../channels/missing-input-format.js";
import type { ResolvedAskMissingInput } from "../../application/hold-policy-ask.js";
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
import type { RequiredInputMissingError } from "./hold-errors.js";
import { missingInputsValueOf } from "./missing-input-answer.js";
import { askKeyFor, type AskIdentity } from "./missing-input-epoch.js";
import type { PauseTarget } from "./pause-channel.js";
import { expiryFailureOf, isRunBound, PauseExpirySignal } from "./pause-expiry-failure.js";
import { ChannelSendError, pauseStep, type PauseQuestion, type PauseStepSite } from "./pause.js";
import { ComponentKind, valueIdOf, type ScopeRecords, type ScopeValueRecord } from "./records.js";
import { expectedProducersOf, isStoredOtherwise, missingInputOf } from "./missing-input.js";
import { assertInputPresent } from "./scope.js";
import type { ExecutionStateType } from "./state.js";

/**
 * The ask for missing required inputs (#1571, `holdPolicy["required-input-missing"].ask`): where a node's required
 * fields have no value the visit does not hold the tree at once but opens one durable pause of the built-in
 * `HoldMissingInputTask` that names every missing field — before the step runs, so no model was called and no effect
 * happened. The pause is recorded under the visit's ask key (`…:missing-input`, `…:missing-input@<lifts>` after a lift)
 * before its channel is asked, so a takeover or a resume finds the same pause and never asks twice; a re-entry compares
 * only the ask's identity (workflow, node, fields), so a build that adds a producer edge still takes the answer. The
 * answer — `{ [field]: value }` — is validated against each field's live shape (`missing-input-answer.ts`) before it is
 * recorded; the visit then goes on with the answered values in its scope. A pause that expires unanswered holds the
 * tree as without an ask (`RequiredInputMissingError`); a lift of that hold starts a new ask (a new epoch of the key).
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
export const ASK_PRODUCER = HOLD_MISSING_INPUT_PRODUCER;

/** The keys of the ask's input a re-entry compares: where and what is missing, never what is told about it. */
const ASK_IDENTITY: readonly string[] = ["workflow", "node", "fields"];

/** The required fields of the node whose slot holds no value, in the order the node declares them. */
const missingFieldsOf = (node: RuntimeNode, state: ExecutionStateType): readonly ResolvedField[] =>
  node.fields.filter((field) => field.isRequired && state.scope[field.slot] === undefined);

/** The target of the ask as this workflow's policy has it: its channel, its wait and its assignees. */
function askedTarget(ask: MissingInputAsk): PauseTarget {
  const base = ask.targetOf(HOLD_MISSING_INPUT_TARGET);
  const { channel, assignees, timeout } = ask.policy;
  // one listed channel is the target's only one; several (a `@ChannelSelector` of the application) are narrowed to the policy's
  const named = [...base.channels].filter(([, one]) => one.cls === channel);
  const channels = named.length > 0 ? new Map(named) : base.channels;
  return {
    ...base,
    channels,
    ...(timeout === undefined ? {} : { timeout }),
    ...(assignees === undefined ? {} : { assign: () => Promise.resolve(assignees) }),
  };
}

/** The frame of the ask's pause: the visit's own, its step key the ask's. */
const frameOfAsk = (frame: FrameSpec, key: string): FrameSpec => ({
  ...frame,
  step: Object.freeze({ ...frame.step, idempotencyKey: key }),
});

/** The ask's identity: the part of its question a re-entry compares (`ASK_IDENTITY`). */
const identityOf = (site: MissingInputSite, missing: readonly ResolvedField[]): AskIdentity => ({
  workflow: site.frame.execution.workflow.name,
  node: site.node.id,
  fields: missing.map((field) => field.name),
});

/** The missing fields as a pause tells them: ids and names, never a value. Only `ASK_IDENTITY` is compared. */
const questionOf = (site: MissingInputSite, missing: readonly ResolvedField[]): PauseQuestion => ({
  kind: PauseKind.ExternalTask,
  step: site.node.id,
  input: {
    ...identityOf(site, missing),
    expected: missing.map((field) => ({
      field: field.name,
      slot: field.slot,
      dtoName: shapeLabel(field.shape),
      description: descriptionOf(field.shape),
      producers: [...expectedProducersOf(site.graph, field.slot)],
    })),
    expectedReply: expectedReplyOf(missing),
  },
  identity: ASK_IDENTITY,
});

/** The error that holds the tree for the first missing field: what the visit threw without an ask. */
const heldFor = (site: MissingInputSite, field: ResolvedField): RequiredInputMissingError =>
  missingInputOf(site.graph, site.node, field, site.state.scope);

/**
 * What an ask that failed is to the visit: an expired pause holds the tree (the run's deadline, when it bound the
 * pause, has the final word); a channel that could not be asked, or a decision it gave that does not fit, holds it too —
 * the pause stays, a lift asks again. Anything else (an interrupt, a stop, a fenced or lost holder) passes as it is.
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

/** The pause step's site of the ask: its key, its target, its answer validated against the live fields. */
function stepSiteOf(
  site: MissingInputSite,
  ask: MissingInputAsk,
  asked: { readonly key: string; readonly missing: readonly ResolvedField[] },
  question: PauseQuestion,
): PauseStepSite {
  return {
    pauses: ask.pause.pauses,
    answers: ask.pause.answers,
    target: askedTarget(ask),
    frame: frameOfAsk(site.frame, asked.key),
    signal: site.signal,
    clock: ask.clock,
    timer: ask.timer,
    // the answer is `{ [field]: value }`, each the field's own value: validated as its live shape before it is recorded
    validate: (decision) => missingInputsValueOf(asked.missing, decision),
    onSend: () => {
      // a holder past its lease asks nobody (a hand-over): checked right before the channel is asked
      site.frame.execution.lease?.assertHeld();
      return reportNodeEvent((base) =>
        ask.observer?.onChannelStart({
          ...base,
          name: HOLD_MISSING_INPUT_TARGET,
          input: question.input,
        }),
      );
    },
    notices: ask.pause.notices,
    log: ask.log,
  };
}

/** The value a person gave for one field, as the scope keeps it: produced by the ask at this node and visit. */
const recordOf = (
  site: MissingInputSite,
  field: ResolvedField,
  value: unknown,
): ScopeValueRecord => ({
  // the node is in the id: two nodes asked in one visit number never share a value id
  valueId: valueIdOf(`${ASK_PRODUCER}@${site.node.id}`, site.frame.step.visitNumber, field.slot),
  slot: field.slot,
  producer: ASK_PRODUCER,
  value,
  builtFrom: [],
});

/**
 * The values the visit's node lacks, asked of people in one pause that names them all. Without an ask (none
 * configured, or the policy off) the first missing field is `RequiredInputMissingError`, as in 0.1.3 (#1552).
 */
export async function suppliedInputsOf(site: MissingInputSite): Promise<SuppliedInputs> {
  const missing = missingFieldsOf(site.node, site.state);
  const [first] = missing;
  if (first === undefined) return NOTHING_SUPPLIED;
  const { ask } = site;
  if (ask === undefined) {
    assertInputPresent(site.graph, site.node, site.state);
    return NOTHING_SUPPLIED;
  }
  // a value the checkpoint holds is asked of nobody (#1757): the release that stored it can read it
  const stored = site.node.fields.find(({ slot }) => isStoredOtherwise(site.state.scope, slot));
  if (stored !== undefined) throw heldFor(site, stored);
  const question = questionOf(site, missing);
  const key = await askKeyFor(site.frame, ask.pause, identityOf(site, missing));
  // a holder past its lease opens no pause and asks nobody (a hand-over): checked right before the ask, as a question step does
  site.frame.execution.lease?.assertHeld();
  const reply = await pauseStep(stepSiteOf(site, ask, { key, missing }, question), question).catch(
    (error: unknown) => failedAsking(error, site, first),
  );
  await reportNodeEvent((base) =>
    ask.observer?.onChannelEnd({
      ...base,
      name: HOLD_MISSING_INPUT_TARGET,
      output: reply.decision,
    }),
  );
  // validated when it was recorded, against the live fields: the values the scope keeps, by field
  const values = reply.decision as Readonly<Record<string, unknown>>;
  const records = missing.map((field) => recordOf(site, field, values[field.name]));
  return {
    scope: Object.fromEntries(records.map((record) => [record.slot, record])),
    usage: reply.usage,
  };
}
