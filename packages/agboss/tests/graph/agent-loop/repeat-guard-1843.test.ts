/**
 * #1843 answer 5 — repeat guard in the agent loop: a tool with an unsettled unknown outbound call or a withheld answer refuses
 * repeating the same tool with canonical-equal arguments deterministically in code with a typed model-readable refusal.
 * Different arguments pass. After an outbound call is settled as not executed, the call may be made again.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ToolMessage } from "../../../src/langchain-adapter/index.js";
import { OutboundCallError } from "../../../src/core/error-families/effect-errors.js";
import { McpError } from "../../../src/core/error-families/remote-errors.js";
import {
  agentLoopGraph,
  loopInputOf,
  loopResultOf,
  noJudges,
} from "../../../src/graph/agent-loop/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { NO_BUDGET_CHECK } from "../../../src/budgets/budget-check.js";
import { NO_ANSWER_TOOLS } from "../../../src/flow/runtime/answer-tools.js";
import { usd } from "../../../src/units/index.js";
import { DEFAULT_MAX_RESULT_SIZE, defineTool, type AnyTool } from "../../../src/tools/index.js";
import type { ToolInterceptorChains } from "../../../src/tool-interceptors/runtime.js";
import type { ExecutionStateType } from "../../../src/flow/runtime/state.js";
import { DEFAULT_CONTEXT_VALUES } from "../../../src/flow/context/context-values.js";
import { callTools, ConversationModel, replyWith, type ScriptedMove } from "./scripted.js";

const PayInput = z.object({ a: z.number(), b: z.string() });
const PayOutput = z.object({ ok: z.boolean(), a: z.number() });

const textOf = (message: { readonly content: unknown } | undefined): string =>
  typeof message?.content === "string" ? message.content : JSON.stringify(message?.content);

function baseState(
  unsettledCalls: readonly ExecutionStateType["unsettledCalls"][number][] = [],
): ExecutionStateType {
  return asFixture<ExecutionStateType>({
    runId: "run-1",
    usage: [],
    approvals: [],
    history: [],
    memory: {},
    path: [],
    piiTokens: {},
    fileTranscripts: {},
    contexts: DEFAULT_CONTEXT_VALUES,
    unsettledCalls,
  });
}

function makeLoop(
  tool: AnyTool,
  moves: readonly ScriptedMove[],
  options: {
    readonly isCallNotExecuted?: (callId: string) => Promise<boolean>;
    readonly interceptors?: ToolInterceptorChains;
  } = {},
) {
  return agentLoopGraph({
    agent: {
      name: "payer-agent",
      binding: {
        model: new ConversationModel(moves),
        settings: {
          model: "fake-model",
          temperature: 0,
          maxTokens: 512,
          price: { inputPerMillion: usd(3), outputPerMillion: usd(6) },
        },
      },
      instructions: "Pay orders.",
      tools: [tool],
      answerTools: NO_ANSWER_TOOLS,
      limits: {
        modelCalls: 10,
        toolCalls: 10,
      },
      maxResultSize: DEFAULT_MAX_RESULT_SIZE,
      knowledge: [],
    },
    bundle: "test",
    budgets: NO_BUDGET_CHECK,
    judges: noJudges,
    ...(options.isCallNotExecuted === undefined
      ? {}
      : { isCallNotExecuted: options.isCallNotExecuted }),
    ...(options.interceptors === undefined ? {} : { interceptors: options.interceptors }),
  });
}

describe("#1843: repeat guard for tools", () => {
  it("refuses repeating an unsettled unknown OutboundCallError with canonical-equal args, allows different args", async () => {
    const seen: Record<string, unknown>[] = [];
    const payTool = defineTool({
      name: "pay",
      description: "Pay an order",
      input: PayInput,
      output: PayOutput,
      run: (input) => {
        seen.push(input);
        if (input.a === 1) {
          throw new OutboundCallError.Unreconciled({
            call: "pay",
            target: "bank",
            operation: "charge",
            idempotencyKey: "k-1",
            reason: "attempt.unknown",
            detail: "timeout",
          });
        }
        return Promise.resolve({ ok: true, a: input.a });
      },
    });

    const loop = makeLoop(payTool, [
      callTools({ id: "c1", name: "pay", args: { a: 1, b: "x" } }),
      // key order swapped: canonical digest matches { a: 1, b: "x" }
      callTools({ id: "c2", name: "pay", args: { b: "x", a: 1 } }),
      callTools({ id: "c3", name: "pay", args: { a: 2, b: "x" } }),
      replyWith("done"),
    ]);

    const after = await loop.invoke(loopInputOf(baseState(), "payer-agent", "pay"));
    const result = loopResultOf(after);

    expect(seen).toEqual([
      { a: 1, b: "x" },
      { a: 2, b: "x" },
    ]);
    const toolMsgs = after.messages.filter((m) => m instanceof ToolMessage);
    expect(textOf(toolMsgs[1])).toContain("tool.repeat-unknown-outcome");
    expect(textOf(toolMsgs[1])).toContain("k-1");
    expect(textOf(toolMsgs[2])).toContain("true");
    expect(result.unsettledCalls).toEqual([
      { tool: "pay", argsDigest: expect.any(String), why: "unknown-outcome", callId: "k-1" },
    ]);
  });

  it("refuses repeating a bare MCP unknown failure, but allows retrying after isNotExecuted: true", async () => {
    const runs: number[] = [];
    const mcpTool = defineTool({
      name: "mcp_write",
      description: "Write via MCP",
      input: PayInput,
      output: PayOutput,
      run: (input) => {
        runs.push(input.a);
        if (input.a === 1) throw new McpError.Unavailable();
        throw new McpError.Unavailable({ isNotExecuted: true });
      },
    });

    const loop = makeLoop(mcpTool, [
      callTools({ id: "c1", name: "mcp_write", args: { a: 1, b: "x" } }),
      callTools({ id: "c2", name: "mcp_write", args: { a: 1, b: "x" } }),
      callTools({ id: "c3", name: "mcp_write", args: { a: 2, b: "x" } }),
      callTools({ id: "c4", name: "mcp_write", args: { a: 2, b: "x" } }),
      replyWith("done"),
    ]);

    const after = await loop.invoke(loopInputOf(baseState(), "payer-agent", "write"));
    expect(runs).toEqual([1, 2, 2]);
    const toolMsgs = after.messages.filter((m) => m instanceof ToolMessage);
    expect(textOf(toolMsgs[1])).toContain("tool.repeat-unknown-outcome");
  });

  it("allows the same call again once the outbound call is settled as not executed", async () => {
    const calls = vi.fn((input: { a: number; b: string }) =>
      Promise.resolve({ ok: true, a: input.a }),
    );
    const failingTool = defineTool({
      name: "pay",
      description: "Pay",
      input: PayInput,
      output: PayOutput,
      run: () => {
        throw new OutboundCallError.Unreconciled({
          call: "pay",
          target: "bank",
          operation: "charge",
          idempotencyKey: "k-settled",
          reason: "attempt.unknown",
          detail: "timeout",
        });
      },
    });
    const okTool = defineTool({
      name: "pay",
      description: "Pay",
      input: PayInput,
      output: PayOutput,
      run: (input) => calls(input),
    });

    const firstLoop = makeLoop(failingTool, [
      callTools({ id: "c1", name: "pay", args: { a: 7, b: "z" } }),
      replyWith("stopped"),
    ]);
    const first = loopResultOf(
      await firstLoop.invoke(loopInputOf(baseState(), "payer-agent", "pay")),
    );
    expect(first.unsettledCalls).toHaveLength(1);
    expect(first.unsettledCalls[0]?.callId).toBe("k-settled");

    const secondLoop = makeLoop(
      okTool,
      [callTools({ id: "c2", name: "pay", args: { a: 7, b: "z" } }), replyWith("ok")],
      { isCallNotExecuted: (id) => Promise.resolve(id === "k-settled") },
    );
    await secondLoop.invoke(loopInputOf(baseState(first.unsettledCalls), "payer-agent", "pay"));
    expect(calls).toHaveBeenCalledOnce();
  });

  it("treats a withheld answer as executed and refuses repeating the same arguments across visits", async () => {
    const runs: number[] = [];
    const noteTool = defineTool({
      name: "send_note",
      description: "Send a note",
      input: PayInput,
      output: PayOutput,
      run: (input) => {
        runs.push(input.a);
        return Promise.resolve({ ok: true, a: input.a });
      },
    });
    const failingAfter: ToolInterceptorChains = () => [
      {
        name: "broken-after",
        toolType: undefined,
        beforeMethod: undefined,
        afterMethod: undefined,
        afterErrorMethod: undefined,
        instance: {
          afterAnyTool: (ctx) => {
            const input = (ctx as { input: { a: number } }).input;
            if (input.a === 5) return Promise.reject(new Error("detector down"));
            return Promise.resolve({ kind: "proceed" });
          },
        },
      },
    ];

    const firstLoop = makeLoop(
      noteTool,
      [callTools({ id: "c1", name: "send_note", args: { a: 5, b: "m" } }), replyWith("done")],
      { interceptors: failingAfter },
    );
    const first = loopResultOf(
      await firstLoop.invoke(loopInputOf(baseState(), "payer-agent", "send")),
    );
    expect(first.unsettledCalls).toEqual([
      { tool: "send_note", argsDigest: expect.any(String), why: "withheld" },
    ]);

    const secondLoop = makeLoop(noteTool, [
      callTools({ id: "c2", name: "send_note", args: { b: "m", a: 5 } }),
      callTools({ id: "c3", name: "send_note", args: { a: 6, b: "m" } }),
      replyWith("done"),
    ]);
    const after = await secondLoop.invoke(
      loopInputOf(baseState(first.unsettledCalls), "payer-agent", "send again"),
    );
    expect(runs).toEqual([5, 6]);
    const toolMsgs = after.messages.filter((m) => m instanceof ToolMessage);
    expect(textOf(toolMsgs[0])).toContain("tool.repeat-withheld");
  });
});
