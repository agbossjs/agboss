import type { Class } from "../components/injection.js";
import type { ExecutionStreamEvent } from "../run/types.js";
import type { Untracked } from "../flow/metadata.js";
import type { AgentCallOptions, AgentInput, AgentRun, RenderedPrompt } from "./agent-types.js";
import { TestModelProvider } from "./test-model-provider.js";
import { TEST_RUNNER_BUDGETS } from "./default-budgets.js";
import { agentServicesOf } from "./agent-services.js";
import { agentWorkflowOf } from "./agent-workflow.js";
import { TEST_RUNNER_ACTION_TIMEOUT, TEST_RUNNER_MAX_TOKENS } from "./units/unit-models.js";
import type { ModelScript } from "./script-book.js";
import type { RecordedInputOf, TurnFor } from "./script-types.js";
import type { UnitModelScript } from "./units/unit-types.js";
import { testModule, type TestModule, type TestModuleOptions } from "./test-module.js";

/**
 * `testAgent(Agent, options?)` (#995): one `@Agent` on its own — its real visit (prompt, model, tool
 * loop, interceptors, input and output guardrails, PII policies, files, memory, judges) over
 * scripted models, at `$0`, with no `@Workflow` or `@Application` of the project. An agent's prompt,
 * model, tools and judges are its own declaration, so the test assembles the application around it:
 * a one-agent workflow of its own, the options and the `components` a test lists. Naming `workflow`
 * runs the agent as that workflow configures it (its defaults, its policies, its services); the
 * application's `defaults` are not found from a workflow, so a test names the ones it needs in
 * `defaults`, and `maxTokens` and the action `timeout` it leaves out are the test runner's.
 */

/** What `testAgent` takes: the module's options, and optionally the workflow the agent is a node of. */
export interface TestAgentOptions extends Omit<TestModuleOptions, "components"> {
  /** The `@Workflow` the agent is a node of; left out, the agent runs on its own declaration. */
  readonly workflow?: Class;
  /** Services and infrastructure the agent's tools use, besides what its workflow lists. */
  readonly components?: readonly Class[];
}

/** What a call takes: the agent's declared input fields as plain values, or the message as its model reads it. */
export type AgentInputOf<TAgent extends Class> =
  string | Untracked<RecordedInputOf<InstanceType<TAgent>>>;

/** What one call of a test agent takes: the run's options, and the model turns the call needs. */
export interface AgentCallOf<TAgent extends Class> extends AgentCallOptions {
  /**
   * The agent's own model turns for this call, queued after those `mockModel()` scripted:
   * `agent("hi", { model: replyWith(AnswerDto, { text: "Hello" }) })` — what a runner declared once
   * in a `describe` gives each `it` its own answers. A turn nothing used fails the test at `close()`.
   */
  readonly model?: UnitModelScript<InstanceType<TAgent>>;
}

/** The events of a streamed call, and the call's result once it ended. */
export interface AgentStreamRun extends AsyncIterable<ExecutionStreamEvent> {
  /** What `run` gives for the same call; rejects with the call's failure. */
  readonly result: Promise<AgentRun>;
}

/**
 * The agent as a function of its input: `await agent("Where is order 9?")` is its reply — its text,
 * or its answer's JSON. `run` is the same call with everything the visit decided; `stream` the same
 * call as the events its caller's `onStream` gets; `renderPrompt` what its model would read, with no
 * model call. The mocks, the clock and `close` are the module's.
 */
export interface AgentRunner<TAgent extends Class = Class> extends Pick<
  TestModule,
  | "mockTool"
  | "mockService"
  | "mockMcp"
  | "mockRag"
  | "mockA2A"
  | "clock"
  | "close"
  | "get"
  | "ready"
> {
  (input: AgentInputOf<TAgent>, options?: AgentCallOf<TAgent>): Promise<string>;
  run(input: AgentInputOf<TAgent>, options?: AgentCallOf<TAgent>): Promise<AgentRun>;
  stream(input: AgentInputOf<TAgent>, options?: AgentCallOf<TAgent>): AgentStreamRun;
  renderPrompt(
    input: AgentInputOf<TAgent>,
    options?: Pick<AgentCallOptions, "tenant">,
  ): Promise<RenderedPrompt>;
  /** The script of the agent's own model, or of another component's (a `@Judge`, a router). */
  mockModel(component?: Class): ModelScript;
}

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

/** One agent, its module assembled (every assembly error fails here). */
export async function testAgent<TAgent extends Class>(
  agent: TAgent,
  options: TestAgentOptions = {},
): Promise<AgentRunner<TAgent>> {
  const { workflow, components = [], ...rest } = options;
  // on its own, the agent's services come with it; in a workflow, the workflow lists them
  const own =
    workflow === undefined ? [agentWorkflowOf(agent), ...agentServicesOf(agent)] : [workflow];
  // the test's own provider serves the agent's model unless the test names one: a script answers first
  const provider = rest.modelProvider ?? TestModelProvider;
  const module = await testModule({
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
  });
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
