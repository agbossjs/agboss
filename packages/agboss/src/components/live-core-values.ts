import type { WorkflowServices } from "../workflow.js";
import { ArbiterChatModel, ArbiterDecisionModel } from "../flow/decorators/arbiter.js";
import { LiveArbiterModel } from "../flow/runtime/launch/arbiter-live.js";
import { DependantValue } from "./container/container.js";
import { DecisionModel, LiveDecisionModel } from "./decision-model.js";
import { LiveJudgeModel } from "./judge-call.js";
import { Embeddings, LiveEmbeddings } from "./embeddings.js";
import { JudgeChatModel, JudgeDecisionModel } from "./judge-decorators.js";
import type { Token } from "./injection.js";
import { LiveSpendRecorder, SpendRecorder } from "./spend-recorder.js";

/** The tokens of a judge's and an arbiter's own model: a component may depend on them (#1463). */
export const MODEL_TOKENS = [
  JudgeChatModel,
  JudgeDecisionModel,
  ArbiterChatModel,
  ArbiterDecisionModel,
];

/**
 * The core services a component asks for by class, each made for its consumer (`DependantValue`):
 * `deps: [JudgeChatModel]` or `[JudgeDecisionModel]` the model of the judge that is judging (#280), `[ArbiterChatModel]` or `[ArbiterDecisionModel]` of the arbiter
 * (#1283), `[SpendRecorder]` what a tool or an action paid a service (S43), `[DecisionModel]` a
 * decision of a decisions model, charged to the step (#1313).
 */
export const liveCoreValuesOf = (
  services: Pick<WorkflowServices, "decide" | "embed">,
): [Token, unknown][] => [
  [JudgeChatModel, new DependantValue((dependant) => new LiveJudgeModel(dependant))],
  [JudgeDecisionModel, new DependantValue((dependant) => new LiveJudgeModel(dependant))],
  [ArbiterChatModel, new DependantValue((dependant) => new LiveArbiterModel(dependant))],
  [ArbiterDecisionModel, new DependantValue((dependant) => new LiveArbiterModel(dependant))],
  [SpendRecorder, new DependantValue((dependant) => new LiveSpendRecorder(dependant))],
  [
    DecisionModel,
    new DependantValue((dependant) => new LiveDecisionModel(dependant, services.decide)),
  ],
  [Embeddings, new DependantValue((dependant) => new LiveEmbeddings(dependant, services.embed))],
];
