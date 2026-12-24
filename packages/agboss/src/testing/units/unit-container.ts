import {
  createContainer,
  DependantValue,
  UnavailableValue,
  type Container,
} from "../../components/container/container.js";
import { contextValuesOf } from "../../components/context-tokens.js";
import type { Class, Token } from "../../components/injection.js";
import { JudgeChatModel, JudgeDecisionModel } from "../../components/judge-decorators.js";
import { LiveJudgeModel } from "../../components/judge-call.js";
import { ArbiterChatModel, ArbiterDecisionModel } from "../../flow/decorators/arbiter.js";
import { LiveArbiterModel } from "../../flow/runtime/launch/arbiter-live.js";
import { DecisionModel } from "../../components/decision-model.js";
import { Embeddings } from "../../components/embeddings.js";
import { ROUTER_FACTORY } from "../../components/runtime.js";
import { LiveSpendRecorder, SpendRecorder } from "../../components/spend-recorder.js";
import type { RuntimeContexts } from "../../flow/context/runtime-contexts.js";
import { Clock, StoreClock, StoreTimeSource } from "../../infrastructure/clock.js";
import { infrastructureContractOf } from "../../infrastructure/contracts.js";
import { storeOutsideComponent } from "../../app/store-call-bound.js";
import type { ModelGateway } from "../../llm/gateway.js";
import { bindingsOf } from "../services.js";
import { bindUnitRag } from "./unit-rag.js";
import type { RagFetch } from "../../components/rag-retrieval.js";
import type { UnitFencedEffects } from "./unit-fenced-effects.js";
import type { UnitOptions } from "./unit-types.js";
import { envOverridesOf, envResolverOf } from "../../application/env-overrides.js";

/** What a unit runner's container is made of: the core values a component may depend on, the test's `services`. */
const noRouterFactory = new UnavailableValue(
  (dependant) =>
    `${dependant} injects ROUTER_FACTORY, which a unit runner does not have — override the class that uses it`,
);

const noDecisionModel = new UnavailableValue(
  (dependant) =>
    `${dependant} injects DecisionModel, which a unit runner does not have — override the class that uses it`,
);

const noEmbeddings = new UnavailableValue(
  (dependant) =>
    `${dependant} injects Embeddings, which a unit runner does not have — pass services: [mockEmbeddings(model, deterministicHashVector(dimensions))]`,
);

/** What a runner adds to its container: values in place of classes (mocks), a list of what it created. */
export interface UnitContainerExtras {
  readonly values?: ReadonlyMap<Token, unknown>;
  readonly created?: unknown[];
  /** What a `@Rag` reads its passages with instead of its source (`testUnit(Rag, { documents })`). */
  readonly ragFetch?: RagFetch;
}

/** `instance` of `cls` as an application hands it out: a store's work is not judged by the rule of the unit that calls it (#1759). */
function asHandedOut(cls: Class, instance: unknown): unknown {
  const contract = infrastructureContractOf(cls);
  if (contract === undefined || typeof instance !== "object" || instance === null) return instance;
  return storeOutsideComponent(contract, instance);
}

/** The test's `provide(Store, instance)` entries: a ready store is handed out as one the container creates. */
const handedOutValues = (values: ReadonlyMap<Token, unknown>): (readonly [Token, unknown])[] =>
  [...values].map(([token, value]) => [
    token,
    typeof token === "function" ? asHandedOut(token as Class, value) : value,
  ]);

export function unitContainer(
  clock: Clock,
  contexts: RuntimeContexts,
  options: UnitOptions,
  fencedEffects: UnitFencedEffects,
  gateway: () => ModelGateway,
  extra: UnitContainerExtras = {},
): Container {
  const core = new Map<Token, unknown>([
    ...fencedEffects.core,
    [ROUTER_FACTORY, noRouterFactory],
    [DecisionModel, noDecisionModel],
    [Embeddings, noEmbeddings],
    ...contextValuesOf(contexts),
    [JudgeChatModel, new DependantValue((dependant) => new LiveJudgeModel(dependant))],
    [JudgeDecisionModel, new DependantValue((dependant) => new LiveJudgeModel(dependant))],
    [ArbiterChatModel, new DependantValue((dependant) => new LiveArbiterModel(dependant))],
    [ArbiterDecisionModel, new DependantValue((dependant) => new LiveArbiterModel(dependant))],
    [SpendRecorder, new DependantValue((dependant) => new LiveSpendRecorder(dependant))],
    [Clock, clock],
    // the runner's stores decide by its clock (#533)
    [StoreClock, new StoreClock(StoreTimeSource.Test, clock)],
  ]);
  const { replacements, values } = bindingsOf(options.services);
  const overrides = envOverridesOf(options.env);
  const container: Container = createContainer(
    { modules: [], core, defaults: fencedEffects.defaults },
    {
      replacements,
      envOf: envResolverOf(overrides, process.env),
      overrides: new Map([...handedOutValues(values), ...(extra.values ?? [])]),
      decorate: asHandedOut,
      onCreate: (instance) => {
        extra.created?.push(instance);
        fencedEffects.onCreate(instance);
        // a `@Rag` source gets its pipeline: the scope, the reranker and the spend of an application
        bindUnitRag(instance, contexts, container, gateway, extra.ragFetch);
      },
    },
  );
  return container;
}
