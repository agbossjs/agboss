/** #995: the types of `testAgent` — one agent, no workflow, its calls and their results. */
import { describe, expectTypeOf, it } from "vitest";
import {
  testAgent,
  type AgentCallOptions,
  type AgentRun,
  type AgentRunner,
  type AgentStreamRun,
  type RenderedPrompt,
} from "../../src/testing/index.js";
import type { ExecutionStreamEvent } from "../../src/run/types.js";
import { AloneAgent } from "./fixtures/alone-agent.fixture.js";

describe("#995: testAgent", () => {
  it("is built with no workflow, and its options are all optional", () => {
    expectTypeOf(testAgent(AloneAgent)).resolves.toEqualTypeOf<AgentRunner<typeof AloneAgent>>();
    expectTypeOf(testAgent(AloneAgent, { tenant: { tenantId: "acme" } })).resolves.toBeObject();
  });

  it("is a function of its input: the reply's text; `run` gives what the visit decided", () => {
    type Runner = AgentRunner<typeof AloneAgent>;
    expectTypeOf<Runner>().toBeCallableWith("input");
    expectTypeOf<Runner>().returns.resolves.toBeString();
    expectTypeOf<Runner["run"]>().returns.resolves.toEqualTypeOf<AgentRun>();
    expectTypeOf<AgentRun["answer"]>().toBeUnknown();
    expectTypeOf<AgentRun["output"]>().toBeString();
  });

  it("streams events and has the result of the same call", () => {
    type Runner = AgentRunner<typeof AloneAgent>;
    expectTypeOf<Runner["stream"]>().returns.toEqualTypeOf<AgentStreamRun>();
    expectTypeOf<AgentStreamRun>().toExtend<AsyncIterable<ExecutionStreamEvent>>();
    expectTypeOf<AgentStreamRun["result"]>().toEqualTypeOf<Promise<AgentRun>>();
  });

  it("renders its prompt with no model call", () => {
    type Runner = AgentRunner<typeof AloneAgent>;
    expectTypeOf<Runner["renderPrompt"]>().returns.resolves.toEqualTypeOf<RenderedPrompt>();
    expectTypeOf<RenderedPrompt>().toEqualTypeOf<{
      readonly instructions: string;
      readonly message: string;
    }>();
  });

  it("a call takes the tenant, the execution values, the history and the owner", () => {
    expectTypeOf<AgentCallOptions["history"]>().toEqualTypeOf<
      readonly { readonly input: string; readonly reply: string }[] | undefined
    >();
    expectTypeOf<AgentCallOptions["execution"]>().toEqualTypeOf<
      Readonly<Record<string, unknown>> | undefined
    >();
    // @ts-expect-error — a call's history is turns, not a string
    const bad: AgentCallOptions = { history: "earlier" };
    expectTypeOf(bad).toBeObject();
  });

  it("the input is a message or the agent's fields, never a number", async () => {
    const agent = await testAgent(AloneAgent);
    // @ts-expect-error — an input is a string or an object of the agent's fields
    void agent(42);
  });
});
