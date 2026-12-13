import type { RunnableConfig } from "../langchain-adapter/runnables.js";
import { meterOf } from "../budgets/execution-budgets.js";
import type { BuiltApp } from "../app/create-app.js";
import type { Class } from "../components/injection.js";
import { JudgeVerdict } from "../components/judge-decorators.js";
import { newRunContext } from "../core/run-context.js";
import { CostReport, type UsageRecord } from "../finops/usage.js";
import { runInFrame, type FrameLease } from "../flow/context/frame.js";
import { contextsOutsideExecution } from "../flow/context/runtime-contexts.js";
import { answerReadingOf, loopPoliciesOf } from "../flow/runtime/loop-policies.js";
import { inputMessageOf } from "../flow/runtime/input-message.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { agentVisit } from "../flow/runtime/runners/agent.js";
import { boundaryInputOf, type BoundaryInput } from "../flow/runtime/runners/boundary-input.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";
import { stepFrameOf } from "../flow/runtime/step-frame.js";
import { joinKeysOf, workflowIdentityOf } from "../flow/runtime/workflow-keys.js";
import type { RuntimeNode } from "../flow/runtime/graph-model.js";
import { agentDefinitions } from "../graph/agent-definitions.js";
import { agentLoopGraph, noJudges, type AgentDefinition } from "../graph/agent-loop/index.js";
import { TEST_IDEMPOTENCY_KEYS } from "../application/idempotency-key.js";
import { systemClock } from "../infrastructure/clock.js";
import { InMemoryCostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import { RunStream } from "../run/stream/run-stream.js";
import type { TenantValues } from "../flow/context/context-values.js";
import type {
  AgentCallOptions,
  AgentInput,
  AgentRun,
  AgentSlice,
  RenderedPrompt,
} from "./agent-types.js";
import { contextValuesOf, isMessage, replyOf, scopeOf, stateOf, TEST_RUN } from "./agent-state.js";
import { TestSetupError } from "./errors.js";
import { testFenceLeaseOf } from "./fence.js";
import { holdTestLease } from "./test-lease.js";
import { nodeNameOf } from "./failure-facts.js";
import { judgeKeyOf } from "./scripted-gateway.js";

/**
 * One agent of an application on its own (#995): its real visit — the loop (model turns, tools,
 * interceptors, judges), its input and output guardrails, its PII policies at the model, its files,
 * its memory — as the workflow's step runs it, over the input a test gives and the scripted models
 * of the test. No flow, no start, no finish, no pause for an approval (a gated tool is approved).
 */

const TEST_THREAD = "agent-test-thread";

/**
 * The judges a call runs: a code judge always, a model judge when the test scripted it — scripting
 * it exercises its verdicts and the retry loop; one nobody scripted passes, so a test of something
 * else stays green.
 */
const judgesOf = (
  judges: AgentDefinition["judges"],
  isScripted: (key: string) => boolean,
): AgentDefinition["judges"] =>
  judges?.map((judge) =>
    judge.binding === undefined || isScripted(judgeKeyOf(judge.name))
      ? judge
      : { name: judge.name, output: judge.output, handler: { judge: () => JudgeVerdict.passed() } },
  );

/** One agent of a built app, and what a call of it is made from. */
class AgentSite implements AgentSlice {
  readonly #built: BuiltApp;
  readonly #node: RuntimeNode;
  readonly #definition: AgentDefinition;
  readonly #isScripted: (key: string) => boolean;
  readonly #isText: boolean;
  /** The calls made so far: each holds a lease of its own. */
  #calls = 0;

  constructor(built: BuiltApp, target: Class, isScripted: (key: string) => boolean) {
    const name = nodeNameOf(target);
    const definition = agentDefinitions(built.deps).get(name);
    const node = built.bundle.graph.nodes.get(name);
    if (definition === undefined || node === undefined) {
      throw new TestSetupError({
        message: `app.runAgent(${target.name}): not an agent of this application`,
      });
    }
    this.#built = built;
    this.#node = node;
    this.#definition = definition;
    this.#isScripted = isScripted;
    const { declaration } = node;
    this.#isText =
      declaration.kind === ComponentKind.Agent && declaration.options.output === undefined;
  }

  /** The loops of one call: its judges are the test's at that moment. */
  #loops() {
    const { deps } = this.#built;
    const clock = deps.clock ?? systemClock;
    const budgets = meterOf({ ledger: new InMemoryCostLedgerRepository(), clock }, [], 0);
    const agent = {
      ...this.#definition,
      judges: judgesOf(this.#definition.judges, this.#isScripted),
    };
    return {
      loop: agentLoopGraph({
        agent,
        bundle: deps.config.name,
        budgets,
        judges: noJudges,
        ...loopPoliciesOf(deps, this.#node.id, agent),
        observer: deps.observer,
      }),
      files: answerReadingOf(deps, agent, { budgets }),
    };
  }

  #stateFor(
    input: AgentInput,
    tenant: TenantValues | undefined,
    options: AgentCallOptions,
  ): ExecutionStateType {
    const { deps } = this.#built;
    const contexts = deps.contexts ?? contextsOutsideExecution(workflowIdentityOf(deps));
    const scope = isMessage(input) ? {} : scopeOf(this.#node, input, this.#node.id);
    return stateOf(
      this.#node.id,
      contextValuesOf(contexts, tenant, options),
      scope,
      options.history ?? [],
    );
  }

  #boundaryOf(state: ExecutionStateType, input: AgentInput): BoundaryInput {
    const boundary = boundaryInputOf(this.#node, state, this.#built.deps.pii);
    return isMessage(input) ? { input, pii: boundary.pii } : boundary;
  }

  renderPrompt(input: AgentInput, tenant: TenantValues | undefined): RenderedPrompt {
    const state = this.#stateFor(input, tenant, {});
    const message = isMessage(input) ? input : inputMessageOf(this.#node.fields, state);
    return { instructions: this.#definition.instructions, message };
  }

  /** The run's config: its context (the tenant, owner and stream of the call), the clock, the signal. */
  #configOf(
    state: ExecutionStateType,
    options: AgentCallOptions,
    lease: FrameLease,
  ): RunnableConfig {
    const controller = new AbortController();
    const clock = this.#built.deps.clock ?? systemClock;
    const run = {
      ...newRunContext({
        runId: TEST_RUN,
        threadId: TEST_THREAD,
        signal: controller.signal,
        ownerId: options.ownerId,
        tenantId: state.contexts.tenant.tenantId,
      }),
      fingerprintKeys: TEST_IDEMPOTENCY_KEYS,
      // the call's held lease: an `Idempotency` tool fences its effects under it, as in a unit runner
      lease,
      ...(options.onStream === undefined ? {} : { stream: new RunStream(options.onStream) }),
    };
    return { configurable: { run, clock }, signal: controller.signal };
  }

  async replyWith(
    input: AgentInput,
    tenant: TenantValues | undefined,
    options: AgentCallOptions,
  ): Promise<AgentRun> {
    const { deps } = this.#built;
    const state = this.#stateFor(input, tenant, options);
    const clock = deps.clock ?? systemClock;
    this.#calls += 1;
    const lease = testFenceLeaseOf(
      {},
      {
        tenantId: state.contexts.tenant.tenantId,
        executionId: `${TEST_RUN}-${String(this.#calls)}`,
        clock,
      },
    );
    const config = this.#configOf(state, options, lease);
    const spent: UsageRecord[] = [];
    const workflow = workflowIdentityOf(deps);
    const frame = stepFrameOf(this.#node, state, config, {
      workflow,
      contexts: deps.contexts ?? contextsOutsideExecution(workflow),
      components: joinKeysOf(deps).components,
      observer: deps.observer,
    });
    const services = {
      reportUsage: (record: UsageRecord): void => {
        spent.push(record);
      },
    };
    const site = { node: this.#node, loops: this.#loops(), deps, state, config };
    const release = await holdTestLease(deps.container, lease, clock);
    const visit = await runInFrame({ ...frame, services }, () =>
      agentVisit(site, this.#boundaryOf(state, input)),
    ).finally(release);
    const { value, variant } = visit.value ?? { value: undefined, variant: undefined };
    return {
      output: replyOf(value, this.#isText),
      spend: CostReport.fromUsage([...(visit.usage ?? []), ...spent]),
      answer: this.#isText ? undefined : value,
      variant,
      toolCalls: visit.toolCalls ?? [],
      retrievals: visit.retrievals ?? [],
      judgeVerdicts: visit.judgeVerdicts ?? [],
      guardrailDecisions: visit.guardrailDecisions ?? [],
    };
  }
}

/** One agent of the app on its own. */
export function agentSlice(
  built: BuiltApp,
  target: Class,
  isScripted: (key: string) => boolean,
): AgentSlice {
  return new AgentSite(built, target, isScripted);
}
