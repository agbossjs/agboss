import { HumanMessage } from "../../langchain-adapter/messages.js";
import { verdictOfJudge } from "../../judges/declarative-judge.js";
import type {
  AnyJudgeInput,
  JudgeOutputShape,
  JudgeVerdict,
} from "../../components/judge-decorators.js";
import { PlainTextDto } from "../../dto/standard/framework.js";
import type { DtoClass } from "../../dto/types.js";
import { isWrapper, Wrapper } from "../../flow/dto-wrappers.js";
import { hydrated, hydratedIfDto as asInstance } from "../../dto/hydrate.js";
import type { UsageRecord } from "../../finops/usage.js";
import { StepError } from "../../core/error-families/step-errors.js";
import type { JudgeRejection } from "../step-coordinates.js";
import { judgeFailureOf } from "./judge-failure.js";
import { retryPrompt } from "./judge-retry-prompt.js";
import type { AsyncNode } from "../types.js";
import type { AgentJudge, AgentLoopDeps } from "./deps.js";
import { reportNodeEvent } from "../../flow/observers/execution-event.js";
import { meteredModel } from "./judge-model.js";
import { judgeBudgetCheckOf } from "./judge-budget.js";
import { carryMediaOnFailure, newMediaList, verdictRecordOf } from "./judge-verdict-record.js";
import { loopPoliciesOf } from "./model-pii.js";
import { modelReadingMaskOf, type ModelReadingMask } from "../../pii/model-boundary.js";
import type { JudgeVerdictRecord } from "../../flow/runtime/step-records.js";
import { carryRecords } from "../../flow/runtime/carried-records.js";
import { loopUsage, type AgentLoopStateType, type AgentLoopUpdate } from "./state.js";
import type { FileContent } from "../../files/file-bytes.js";
import { countBoundOf } from "../count-limit.js";
import type { JudgedFiles } from "./judge-files.js";
import { lazyLoad, type Clock } from "../../infrastructure/clock.js";
import { extractRunContext } from "../../core/run-context.js";
import { agentStreamOf } from "../../run/stream/agent-stream.js";
import { StreamDiscardReason } from "../../run/types.js";
import { AgentRetryReason, reportAgentRetry } from "./retry-event.js";

/**
 * The class of each value of the answer (#262 S125): the class of the answer tool it was answered
 * with, by its name among the agent's answer tools (#1465) — never by a position, never by the shape.
 */
function answeredClassesOf(state: AgentLoopStateType, deps: AgentLoopDeps): readonly DtoClass[] {
  const { tools } = deps.agent.answerTools;
  return state.answeredWith.map((name) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool === undefined) {
      throw new TypeError(`${deps.agent.name}: no answer tool named ${name}`);
    }
    return tool.dto;
  });
}

/** The class of a list's item at an index. */
function classAt(classes: readonly DtoClass[], index: number): DtoClass {
  const dto = classes[index];
  if (dto === undefined) throw new TypeError(`no answer tool for item ${String(index)}`);
  return dto;
}

/** The items of a list answer as values: a `listOf(…)` answer keeps `{ variant, value }`. */
function itemValuesOf(deps: AgentLoopDeps, value: unknown): readonly unknown[] {
  const items: readonly unknown[] = Array.isArray(value) ? value : [];
  if (!deps.agent.answerTools.hasVariants) return items;
  return items.map((item): unknown =>
    typeof item === "object" && item !== null ? Reflect.get(item, "value") : item,
  );
}

/**
 * The one class the items of a `listOf(XDto)` judge are read as: the class of the agent's list — or, when
 * the agent's list may hold several classes (each extending `XDto`), the judge's `XDto`.
 */
function listClassOf(deps: AgentLoopDeps, output: JudgeOutputShape): DtoClass {
  const [only, ...others] = deps.agent.answerTools.tools;
  if (only !== undefined && others.length === 0) return only.dto;
  const element =
    typeof output === "function" || output.kind !== Wrapper.List ? output : output.element;
  if (typeof element !== "function") throw new TypeError("a list judge of one class has one class");
  return element;
}

/**
 * What a judge reads (#262 S115, S125), in the shape of its `output`: the validated answer and the
 * class it validated as — a text agent's text as a `PlainTextDto`; one value with its answer
 * tool's class; a list with its one class, or, for a `listOf(A, B, …)` judge, each item an
 * instance of its class. Each judge gets its own copy, so no judge changes the answer the step gives.
 */
function judgedInputOf(
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
  judge: AgentJudge,
  text: string,
  files: readonly FileContent[],
): AnyJudgeInput {
  // the visit's tool calls so far, every attempt's (#395): real values, as the step's code sees them
  const base = {
    task: state.inputMessage,
    attempt: state.retries,
    toolCalls: state.trajectory,
    retrievals: state.retrievals,
    history: state.history,
    files,
  };
  // `hydrated` registers the class: no agent with an `output` may have done it before
  if (state.answer === null) return { ...base, output: hydrated(PlainTextDto, { text }) };
  const value: unknown = structuredClone(state.answer.value);
  const classes = answeredClassesOf(state, deps);
  if (!deps.agent.answerTools.isList) {
    const [dto] = classes;
    if (dto === undefined) throw new TypeError(`${deps.agent.name}: an answer without a class`);
    return { ...base, output: asInstance(dto, value) };
  }
  const items = itemValuesOf(deps, value);
  const { output } = judge;
  const judgesVariants =
    typeof output !== "function" && output.kind === Wrapper.List && isWrapper(output.element);
  if (!judgesVariants) {
    const dto = listClassOf(deps, output);
    return { ...base, output: items.map((item) => asInstance(dto, item)) };
  }
  // a `listOf(A, B, …)` judge: each item an instance of the class it validated as
  return {
    ...base,
    output: items.map((item, index) => asInstance(classAt(classes, index), item)),
  };
}

/** The files the judges read, read on the first judged answer: the judges of files are rare (#205). */
async function judgedFilesOfLazily(
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
): Promise<JudgedFiles> {
  const { judgedFilesOf } = await lazyLoad(import("./judge-files.js"));
  return judgedFilesOf(state, deps);
}

/** A judge's model reads as the agent's model does (#708): its policies, values and tokens. */
const judgeReadingOf = (
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
): ModelReadingMask | undefined => modelReadingMaskOf(loopPoliciesOf(state, deps), state.piiTokens);

/** The judges that rejected the reply, in the agent's order; every judge runs, its verdict kept. */
async function rejectionsOf(
  state: AgentLoopStateType,
  deps: AgentLoopDeps,
  text: string,
  spent: { readonly usage: UsageRecord[]; readonly verdicts: JudgeVerdictRecord[] },
  judges: NonNullable<AgentLoopDeps["agent"]["judges"]>,
  clock: Clock,
): Promise<JudgeRejection[]> {
  const agent = deps.agent.name;
  const rejected: JudgeRejection[] = [];
  // the files its model read, read again pinned (#899 §3, §8): once for every judge, asked only when one is
  const seen = await judgedFilesOfLazily(state, deps);
  spent.usage.push(...seen.usage);
  for (const judge of judges) {
    const input = judgedInputOf(state, deps, judge, text, seen.files);
    const event = { judge: judge.name, agent };
    await reportNodeEvent((base) =>
      deps.observer?.onJudgeStart({ ...base, ...event, input: text }),
    );
    const media = newMediaList();
    const model = meteredModel(
      judge,
      spent.usage,
      judgeReadingOf(state, deps),
      seen.pieces,
      judgeBudgetCheckOf(state, deps, spent.usage),
      media,
    );
    const verdict: JudgeVerdict = await verdictOfJudge(judge, input, model, clock).catch(
      (error: unknown) => {
        const failure = judgeFailureOf(agent, loopUsage(state), error, spent.usage);
        throw carryMediaOnFailure(failure, judge.name, state.retries, spent.verdicts, media);
      },
    );
    spent.verdicts.push(verdictRecordOf(judge.name, state.retries, verdict, media));
    await reportNodeEvent((base) =>
      deps.observer?.onJudgeEnd({ ...base, ...event, output: verdict }),
    );
    if (!verdict.passed) rejected.push({ judge: judge.name, reason: verdict.reason });
  }
  return rejected;
}

/**
 * The quality gate after the agent's reply: every `@Judge` of the agent judges its answer, as its
 * DTO, with its own model (spend recorded as `judge:<name>`). All pass → the reply is the agent's answer. A rejection
 * sends its reason back to the model for a retry; after `maxRetries` retries → `StepError.QualityGate`.
 */
export function makeJudgeNode(deps: AgentLoopDeps): AsyncNode<AgentLoopStateType, AgentLoopUpdate> {
  const { name: agent, judges = [] } = deps.agent;
  // a value that is no count (untyped code, parsed JSON) is 0 retries, never endless ones (#1373)
  const maxRetries = deps.agent.maxRetries === undefined ? 0 : countBoundOf(deps.agent.maxRetries);
  return async (state, config) => {
    if (judges.length === 0 || state.reply === null) return {};
    const judged: UsageRecord[] = [];
    const verdicts: JudgeVerdictRecord[] = [];
    const rejected = await rejectionsOf(
      state,
      deps,
      state.reply,
      { usage: judged, verdicts },
      judges,
      extractRunContext(config, state.runId).clock,
    );
    // counted at once (#338), in the ledger at once (#727)
    const usage = [...deps.budgets.tally(judged, state.flowPath)];
    if (rejected.length === 0) return { usage, judgeVerdicts: verdicts };
    // what the reply streamed is retracted, whether a retry follows or the agent fails (#1006)
    agentStreamOf(config)?.discardLast(StreamDiscardReason.JudgeRejected);
    if (state.retries >= maxRetries) {
      const error = new StepError.QualityGate({
        agent,
        usage: [...loopUsage(state), ...usage],
        rejections: rejected,
        retries: state.retries,
      });
      carryRecords(error, { judgeVerdicts: verdicts }); // this round's, after the loop's (#395 S6)
      throw error;
    }
    const feedback = retryPrompt(rejected);
    await reportAgentRetry(deps, {
      reason: AgentRetryReason.JudgeRejected,
      attempt: state.retries + 1,
      maxAttempts: maxRetries + 1,
      feedback,
    });
    return {
      reply: null,
      answer: null,
      answeredWith: [],
      answerFiles: [],
      retries: 1,
      usage,
      judgeVerdicts: verdicts,
      messages: [new HumanMessage(feedback)],
    };
  };
}
