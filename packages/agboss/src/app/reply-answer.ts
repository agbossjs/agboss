import { inTenant } from "../flow/context/tenant-scope.js";
import {
  meterOf,
  type ApplicationBudgets,
  type BudgetMeter,
} from "../budgets/execution-budgets.js";
import type { ExecutionObserverManager } from "../core/observer-manager.js";
import type { ExecutionTracing } from "../tracing/index.js";
import type { ReplyCall, ReplyPii, ReplyReader } from "../channels/reply-reader.js";
import { replyReaderOf } from "../channels/reply-reading.js";
import { HOLD_MISSING_INPUT_TARGET } from "../channels/hold-targets.js";
import type { MissingInputField } from "../channels/missing-input-format.js";
import { readPlainReply } from "../channels/missing-input-reply.js";
import { treeMissingInputFieldsOf } from "./child-deps.js";
import type { UsageRecord } from "../finops/usage.js";
import type { FrameSpec } from "../flow/context/frame.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { PiiPolicySet } from "../pii/policy-set.js";
import type { AgentExecutionOutput } from "../run/types.js";
import type { AppDeps } from "./app-deps.js";
import { ownDepsOf } from "./own-deps.js";
import {
  contextsOf,
  pauseFrameOf,
  treeStateOf,
  pauseTreeOf,
  type TreeState,
} from "./pause-frame.js";

/**
 * A free-text reply read in the first phase of `app.resume` (#267 PR 3), before its pause is
 * closed: its interpreter's model call is checked against the tree's budgets (the amounts read at
 * its start), counted in their ledger at once and traced under the pause's execution; the spend
 * goes into the answer, so the step that takes it adds it to the execution's spend. An unreadable
 * reply throws `PauseError.UninterpretableReply` — its call is counted too — and the pause stays pending.
 * The reading runs in the pause's execution frame — its tenant, its fields, the waiting step — and
 * its model reads through the application's PII policies, the execution's tokens known. Loaded
 * with the first reply (`lazyReplyAnswering`): the root import stays lean (#205).
 */

/** The decision a reply gave, and what reading it cost. */
export interface ReadReply {
  readonly decision: unknown;
  readonly usage: readonly UsageRecord[];
}

/** Reads one reply: the pause, the text, its tree's run as it rests, and the decision's validation. */
export type ReplyAnswering = (
  pause: PauseRecord,
  reply: string,
  run: AgentExecutionOutput | undefined,
  validate: (decision: unknown) => unknown,
) => Promise<ReadReply>;

/** What reading a reply needs from its workflow's app. */
export interface ReplyAnsweringParts {
  readonly workflow: string;
  readonly budgets?: ApplicationBudgets | undefined;
  readonly tracing?: ExecutionTracing | undefined;
  /** The fields an ask for missing inputs waits for (#1571): its reply is read without a model first. */
  readonly missingOf?: MissingFieldsOf;
  /** The tree's state by its root's id: its budgets, contexts and PII tokens. */
  readonly treeStateOf: (pause: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
  }) => Promise<TreeState>;
  /** The frame of the pause's execution and waiting step. */
  readonly frameOf: (pause: PauseRecord, state: TreeState) => Promise<FrameSpec>;
  /** The policies the paused execution's interpreter reads through: its workflow's chain (#1150). */
  readonly piiOf: (state: TreeState, pause: PauseRecord) => ReplyPii;
  /**
   * The observers of the pause's own workflow, masked by its policies (`onChannelInterpreterStart` /
   * `End`): resolved per pause, as its PII policies are, never the answering app's.
   */
  readonly observerOf?: (pause: PauseRecord) => ExecutionObserverManager | undefined;
}

/** One reply to read: `ReplyAnswering`'s arguments and the fields its ask waits for. */
interface ReplyAsked extends Pick<ReplyCall, "pause" | "reply" | "validate" | "missing"> {
  readonly run: Parameters<ReplyAnswering>[2];
}

/** The fields the ask `pause` waits for, by their live shapes; `undefined` for any other pause. */
type MissingFieldsOf = (pause: PauseRecord) => readonly MissingInputField[] | undefined;

/** The tree's budgets as the reading counts them: none without the application's budgets. */
const treeMeterOf = (
  parts: ReplyAnsweringParts,
  state: TreeState,
  spent: number,
): BudgetMeter | undefined =>
  parts.budgets === undefined ? undefined : meterOf(parts.budgets, state.budgets ?? [], spent);

/** The fields an ask of the tree waits for: the ones its pause names, as this build has them. */
function missingFieldsOf(deps: AppDeps): MissingFieldsOf {
  const fieldsAt = treeMissingInputFieldsOf(deps);
  return (pause) => {
    if (pause.target !== HOLD_MISSING_INPUT_TARGET) return undefined;
    const { fields } = pause.input;
    return Array.isArray(fields)
      ? fieldsAt(pause.workflow, pause.nodeId, fields as readonly string[])
      : undefined;
  };
}

/** The reading parts of a workflow's app: the tree's state read from its root's checkpoint. */
export const replyAnsweringPartsOf = (deps: AppDeps): ReplyAnsweringParts => ({
  workflow: deps.config.name,
  budgets: deps.budgets,
  tracing: deps.tracing,
  observerOf: (pause) => {
    let own: ReturnType<typeof ownDepsOf> | undefined;
    try {
      own = ownDepsOf(deps, pause.workflow);
    } catch {
      // a workflow this application no longer has: nobody to tell
    }
    return own?.observer;
  },
  missingOf: missingFieldsOf(deps),
  treeStateOf: (pause) => treeStateOf(deps, pause),
  frameOf: async (pause, state) => pauseFrameOf(deps, pause, await pauseTreeOf(deps, pause, state)),
  piiOf: (state, pause) => {
    const known = state.piiTokens ?? {};
    // the paused execution's workflow under its chain (#1150), never the root's lists alone
    const { pii } = ownDepsOf(deps, pause.workflow);
    if (pii === undefined) return { policies: new PiiPolicySet([], ""), known };
    const sensitive = pii.contextValuesOf(contextsOf(state, pause.tenantId));
    // the tree's key (#334): the root's and its children's, one value one token
    const policies = pii.workflowPolicies.withValues(sensitive).withFieldKey(state.piiKey);
    return { policies, known };
  },
});

/** What the reply's interpreter is called with, and the budgets its call counts against. */
async function interpretationOf(
  parts: ReplyAnsweringParts,
  { pause, run, ...asked }: ReplyAsked,
): Promise<{ readonly call: ReplyCall; readonly meter: BudgetMeter | undefined }> {
  const spent = run?.cost.totalUsd ?? 0;
  const state = await parts.treeStateOf(pause);
  const meter = treeMeterOf(parts, state, spent);
  const trace = {
    bundle: parts.workflow,
    threadId: pause.threadId,
    runId: pause.rootExecutionId,
    tenantId: pause.tenantId,
    contexts: contextsOf(state, pause.tenantId),
  };
  const beforeModelCall = async (): Promise<void> => {
    if (meter === undefined) return;
    await meter.refresh();
    meter.check(spent, run?.path ?? []);
  };
  const callbacks = parts.tracing?.callbacks(trace) ?? [];
  const frame = await parts.frameOf(pause, state);
  const pii = parts.piiOf(state, pause);
  const observer = parts.observerOf?.(pause);
  return { call: { ...asked, pause, beforeModelCall, callbacks, frame, pii, observer }, meter };
}

/** The replies of a workflow's app, read by `reader`: an ask's plain answer first, which needs no interpreter. */
export function replyAnsweringOf(parts: ReplyAnsweringParts, reader: ReplyReader): ReplyAnswering {
  const read: ReplyAnswering = async (pause, reply, run, validate) => {
    const missing = parts.missingOf?.(pause);
    const plain = missing === undefined ? undefined : readPlainReply(missing, reply, validate);
    if (plain?.kind === "read") return { decision: plain.decision, usage: [] };
    const { call, meter } = await interpretationOf(parts, { pause, reply, run, validate, missing });
    // what the reading reports is what its result does not carry: all a failed one paid, the providers before a fallback
    const reported: UsageRecord[] = [];
    const report = (record: UsageRecord): void => void reported.push(record);
    const reading = await reader({ ...call, report }).catch(async (error: unknown) => {
      if (reported.length > 0) {
        meter?.tally(reported);
        await meter?.settled();
      }
      throw error;
    });
    // marked with its ledger id (#727): a later pass that meets it in a child's own state never writes it again
    const spentNow = [...reported, ...reading.usage];
    const usage = meter?.tally(spentNow) ?? spentNow;
    await meter?.settled();
    if (reading.kind === "unreadable") throw reading.error;
    return { decision: reading.decision, usage };
  };
  return (pause, ...rest) => inTenant(pause.tenantId, () => read(pause, ...rest));
}

/** The replies of a workflow's app, on its run deps (the module `lazyReplyAnswering` loads). */
export const replyAnsweringFor = (deps: AppDeps): ReplyAnswering =>
  replyAnsweringOf(replyAnsweringPartsOf(deps), replyReaderOf(deps.replies));
