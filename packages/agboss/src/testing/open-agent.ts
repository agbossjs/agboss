import type { Class } from "../components/injection.js";
import type { ExecutionStreamEvent } from "../run/types.js";
import { agentServicesOf } from "./agent-services.js";
import type { AgentCallOptions, AgentInput, AgentRun } from "./agent-types.js";
import { agentWorkflowOf } from "./agent-workflow.js";
import { TEST_RUNNER_BUDGETS } from "./default-budgets.js";
import type { ModelScript } from "./script-book.js";
import type { TurnFor } from "./script-types.js";
import type {
  AgentCallOf,
  AgentInputOf,
  AgentRunner,
  AgentStreamRun,
  TestAgentOptions,
} from "./test-agent.js";
import { TestModelProvider } from "./test-model-provider.js";
import { openModule, type AssembledCheck, type TestModuleOptions } from "./test-module.js";
import { TEST_RUNNER_ACTION_TIMEOUT, TEST_RUNNER_MAX_TOKENS } from "./units/unit-models.js";

/** How `testAgent` opens its agent: the module around it, and the runner over that module. */

/** The events of one call, handed on as they come: a queue the iterator drains. */
function streamedOf(
  start: (onStream: (event: ExecutionStreamEvent) => void) => Promise<AgentRun>,
): AgentStreamRun {
  const queue: ExecutionStreamEvent[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const result = start((event) => {
    queue.push(event);
    wake?.();
  }).finally(() => {
    ended = true;
    wake?.();
  });
  // the failure reaches the reader of `result`; the iterator only stops
  result.catch(() => undefined);
  return {
    result,
    async *[Symbol.asyncIterator]() {
      while (!ended || queue.length > 0) {
        const next = queue.shift();
        if (next !== undefined) yield next;
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
    },
  };
}

/** The module of one agent: its own declaration, or its workflow, with the test runner's bounds under them. */
function agentModuleOf(agent: Class, options: TestAgentOptions): TestModuleOptions {
  const { workflow, components = [], ...rest } = options;
  // on its own, the agent's services come with it; in a workflow, the workflow lists them
  const own =
    workflow === undefined ? [agentWorkflowOf(agent), ...agentServicesOf(agent)] : [workflow];
  // the test's own provider serves the agent's model unless the test names one: a script answers first
  const provider = rest.modelProvider ?? TestModelProvider;
  return {
    budgets: TEST_RUNNER_BUDGETS,
    ...rest,
    // the bounds a workflow leaves to its application: a test holds no application, so a field the
    // test and the workflow name nothing for is the test runner's (the lowest rung; the workflow's own wins)
    defaults: {
      ...rest.defaults,
      models: { maxTokens: TEST_RUNNER_MAX_TOKENS, ...rest.defaults?.models },
      actions: { timeout: TEST_RUNNER_ACTION_TIMEOUT, ...rest.defaults?.actions },
    },
    modelProvider: provider,
    components: [...new Set([...own, provider, ...components])],
  };
}

/** `testAgent`, its assembly shown to `check` before anything is constructed. */
export async function openAgent<TAgent extends Class>(
  agent: TAgent,
  options: TestAgentOptions,
  check?: AssembledCheck,
): Promise<AgentRunner<TAgent>> {
  const module = await openModule(agentModuleOf(agent, options), check);
  const run = (input: AgentInputOf<TAgent>, call: AgentCallOf<TAgent> = {}): Promise<AgentRun> => {
    const { model, ...rest } = call;
    if (model !== undefined) {
      const script: ModelScript<InstanceType<TAgent>> = module.mockModel(agent);
      script.thenReturn(
        ...((Array.isArray(model) ? model : [model]) as readonly TurnFor<InstanceType<TAgent>>[]),
      );
    }
    return module.runAgent(agent, input as AgentInput, rest);
  };
  const reply = async (input: AgentInputOf<TAgent>, call?: AgentCallOf<TAgent>): Promise<string> =>
    (await run(input, call)).output;
  return Object.assign(reply, {
    run,
    stream: (input: AgentInputOf<TAgent>, call?: AgentCallOf<TAgent>): AgentStreamRun =>
      streamedOf((onStream) => run(input, { ...call, onStream })),
    renderPrompt: (input: AgentInputOf<TAgent>, call?: Pick<AgentCallOptions, "tenant">) =>
      module.renderAgentPrompt(agent, input as AgentInput, call),
    mockModel: (component: Class = agent): ModelScript => module.mockModel(component),
    mockTool: module.mockTool.bind(module),
    mockService: module.mockService.bind(module),
    mockMcp: module.mockMcp.bind(module),
    mockRag: module.mockRag.bind(module),
    mockA2A: module.mockA2A.bind(module),
    clock: module.clock,
    get: module.get.bind(module),
    ready: () => module.ready(),
    close: () => module.close(),
  });
}
