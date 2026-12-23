import type { Class } from "../components/injection.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../dto/index.js";
import type { DtoClass } from "../dto/types.js";
import { onStart, toFinish } from "../flow/builder.js";
import { isWrapper, Wrapper, type ListWrapper } from "../flow/dto-wrappers.js";
import type { AgentOptions } from "../flow/decorators/agent.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { Workflow } from "../flow/decorators/workflow.js";
import { WorkflowFinish } from "../flow/decorators/workflow-finish.js";
import { WorkflowStart, type WorkflowStartInput } from "../flow/decorators/workflow-start.js";
import type { FlowPath } from "../flow/ast.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { Ttl, days } from "../units/index.js";
import { TestSetupError } from "./errors.js";
import { TEST_RUNNER_ACTION_TIMEOUT, TEST_RUNNER_MAX_TOKENS } from "./units/unit-models.js";

/**
 * The workflow `testAgent(Agent)` runs an agent in when none is named (#995): a start, the agent
 * and one finish per answer shape — nothing else. An agent's prompt, model, tools, judges and
 * guardrails are its own declaration, so this graph only gives the application a node to assemble
 * them around; the test calls the agent's visit, never the flow.
 */

/** The agent's options; anything that is not an `@Agent` is a setup error. */
export function agentOptionsOf(agent: Class): AgentOptions {
  const declaration = declarationOf(agent);
  if (declaration?.kind !== ComponentKind.Agent) {
    throw new TestSetupError({
      message: `testAgent(${agent.name || "(anonymous class)"}): not an @Agent`,
    });
  }
  return declaration.options;
}

/**
 * What the finishes of an agent's workflow take as `output`: the text DTO for a text agent, each
 * class of a `oneOf(…)`, the list itself for a `listOf(…)`, the DTO otherwise.
 */
function answerShapesOf(output: unknown): readonly [FinishOutput, ...FinishOutput[]] {
  if (output === undefined) return [WorkflowFinishTextDto];
  if (!isWrapper(output)) return [output as DtoClass];
  if (output.kind === Wrapper.OneOf) return output.variants;
  return [output as ListWrapper];
}

/** What a `@WorkflowFinish` takes as its `output`. */
type FinishOutput = DtoClass | ListWrapper;

/** A finish that ends the workflow with `output`: an empty class of its own. */
function finishOf(output: FinishOutput, index: number): Class {
  @WorkflowFinish({
    name: `agent-test-${String(index + 1)}-workflow-finish`,
    description: "An answer of the agent under test",
    output,
  })
  class AgentTestFinish {}
  return AgentTestFinish;
}

/** The steps of the path a test agent's workflow is made of: the builder, as plain methods. */
interface AgentPath {
  toAgent(agent: Class): AgentPath;
  toFinish(finish: Class): FlowPath;
  toOneOf(branches: readonly unknown[]): FlowPath;
}

/**
 * What the start gives the scope: the agent's fields, with a `historyOf(X)` field given as `X` —
 * a start writes values, and the agent reads them with the history the run keeps.
 */
function startInputOf(input: AgentOptions["input"]): WorkflowStartInput {
  if (input === undefined) return { message: WorkflowStartTextDto };
  return Object.fromEntries(
    Object.entries(input).map(([field, shape]) => [
      field,
      isWrapper(shape) && shape.kind === Wrapper.History ? shape.dto : shape,
    ]),
  );
}

/** A fresh workflow of one start, the agent and a finish for each class it answers with. */
export function agentWorkflowOf(agent: Class): Class {
  const options = agentOptionsOf(agent);
  @WorkflowStart({
    name: "agent-test-workflow-start",
    description: "The input of the agent under test",
    // a map of the agent's own fields: the start gives the scope everything the agent reads
    input: startInputOf(options.input),
  })
  class AgentTestStart {}
  const finishes = answerShapesOf(options.output).map(finishOf);
  // the builder's types follow the generated tables of a project; this graph is made at run time
  const begin: AgentPath = onStart(AgentTestStart as never) as never;
  const path = begin.toAgent(agent);
  const [only, ...others] = finishes;
  const flow =
    others.length === 0 && only !== undefined
      ? path.toFinish(only)
      : path.toOneOf(finishes.map((finish) => toFinish(finish as never)));
  // the one place that supplies the bounds a workflow declares (#1462): the agent under test has no workflow
  @Workflow({
    name: "agent-test-workflow",
    version: "0.0.0",
    runTtl: days(7),
    historyTtl: Ttl.None,
    flow: [flow],
    defaults: {
      models: { maxTokens: TEST_RUNNER_MAX_TOKENS },
      actions: { timeout: TEST_RUNNER_ACTION_TIMEOUT },
    },
  })
  class AgentTestWorkflow {}
  return AgentTestWorkflow;
}
