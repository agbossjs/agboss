/**
 * Focused behavioral tests for `pii-media` shard helpers: `workflowShapesOf`, `withoutRefusedArguments`,
 * `refusedUnknownCall`, `DetectorWait`, and `maskedLine`.
 */
import { describe, expect, it, vi } from "vitest";
import { workflowShapesOf } from "../../src/app/workflow-shapes.js";
import { Text } from "../../src/dto/index.js";
import { withoutRefusedArguments } from "../../src/graph/agent-loop/refused-arguments.js";
import { refusedUnknownCall } from "../../src/graph/agent-loop/refused-calls.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { PiiAction, Tool } from "../../src/index.js";
import { AIMessage } from "../../src/langchain-adapter/messages.js";
import { DetectorWait, isFailedText } from "../../src/logging/detector-wait.js";
import { maskedLine } from "../../src/logging/line-mask.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

describe("workflowShapesOf", () => {
  class TenantDto {
    @Text({ prompt: "tenant secret", sensitive: PiiAction.mask() })
    tenantSecret!: string;
  }
  class ExecutionDto {
    @Text({ prompt: "exec secret", sensitive: PiiAction.mask() })
    execSecret!: string;
  }
  class FlowDto {
    @Text({ prompt: "flow secret", sensitive: PiiAction.mask() })
    flowSecret!: string;
  }
  class ToolInDto {
    @Text({ prompt: "tool in secret", sensitive: PiiAction.mask() })
    toolInSecret!: string;
  }
  class ToolOutDto {
    @Text({ prompt: "tool out secret", sensitive: PiiAction.mask() })
    toolOutSecret!: string;
  }
  class NonAgentInDto {
    @Text({ prompt: "non-agent in secret", sensitive: PiiAction.mask() })
    nonAgentInSecret!: string;
  }
  class NonAgentOutDto {
    @Text({ prompt: "non-agent out secret", sensitive: PiiAction.mask() })
    nonAgentOutSecret!: string;
  }
  @Tool({
    name: "shaped-tool",
    description: "Tool with sensitive DTOs",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: ToolInDto,
    output: ToolOutDto,
  })
  class ShapedTool {
    execute(input: ToolInDto): Promise<ToolOutDto> {
      return Promise.resolve({ toolOutSecret: input.toolInSecret });
    }
  }
  @Tool({
    name: "non-agent-tool",
    description: "Tool attached to a non-agent node",
    effect: "at-least-once",
    reason: "a test double: a repeat of its step is harmless",
    input: NonAgentInDto,
    output: NonAgentOutDto,
  })
  class NonAgentTool {
    execute(input: NonAgentInDto): Promise<NonAgentOutDto> {
      return Promise.resolve({ nonAgentOutSecret: input.nonAgentInSecret });
    }
  }

  it("collects sensitive shapes from contexts, graph DTOs, and agent tool inputs/outputs while ignoring non-agents and non-tools", () => {
    const shapes = workflowShapesOf(
      asFixture<Parameters<typeof workflowShapesOf>[0]>({
        graph: {
          nodes: new Map([
            [
              "agent-with-tools",
              {
                declaration: {
                  kind: ComponentKind.Agent,
                  options: { tools: [ShapedTool, {}] },
                },
              },
            ],
            ["agent-without-tools", { declaration: { kind: ComponentKind.Agent, options: {} } }],
            [
              "non-agent",
              {
                declaration: {
                  kind: ComponentKind.Action,
                  options: { tools: [NonAgentTool] },
                },
              },
            ],
          ]),
          dtos: new Map([["FlowDto", FlowDto]]),
        },
      }),
      asFixture<Parameters<typeof workflowShapesOf>[1]>({
        tenantContext: TenantDto,
        executionContext: ExecutionDto,
      }),
    );

    // Plain JSON objects (not class instances) require `dtos` to be populated
    expect(shapes.hiddenIn({ tenantSecret: "t" })).toMatchObject({
      tenantSecret: expect.stringMatching(/^</u) as unknown,
    });
    expect(shapes.hiddenIn({ execSecret: "e" })).toMatchObject({
      execSecret: expect.stringMatching(/^</u) as unknown,
    });
    expect(shapes.hiddenIn({ flowSecret: "f" })).toMatchObject({
      flowSecret: expect.stringMatching(/^</u) as unknown,
    });
    expect(shapes.hiddenIn({ toolOutSecret: "o" })).toMatchObject({
      toolOutSecret: expect.stringMatching(/^</u) as unknown,
    });
    expect(shapes.hiddenIn({ nonAgentOutSecret: "visible" })).toEqual({
      nonAgentOutSecret: "visible",
    });

    const maskedInput = shapes.argumentsOf("shaped-tool", {
      toolInSecret: "secret-in",
      plain: "ok",
    }) as Record<string, unknown>;
    expect(maskedInput).toMatchObject({
      toolInSecret: expect.stringMatching(/^</u) as unknown,
      plain: "ok",
    });
    expect(shapes.argumentsOf("non-agent-tool", { nonAgentInSecret: "visible" })).toEqual({
      nonAgentInSecret: "visible",
    });
  });
});

describe("withoutRefusedArguments", () => {
  it("returns empty when there is no move and leaves moves untouched when nothing is refused", () => {
    expect(withoutRefusedArguments({ move: null, prepared: {} })).toEqual([]);

    const noCalls = new AIMessage({ content: "hi" });
    expect(withoutRefusedArguments({ move: noCalls, prepared: {} })[0]).toBe(noCalls);

    const missingCalls = asFixture<AIMessage>({ content: "hi", tool_calls: undefined });
    const refusedEmpty = asFixture<Parameters<typeof withoutRefusedArguments>[0]["prepared"]>({
      "": { kind: "refused" },
    });
    expect(withoutRefusedArguments({ move: missingCalls, prepared: refusedEmpty })[0]).toBe(
      missingCalls,
    );

    const unnamedCall = new AIMessage({
      content: "hi",
      tool_calls: [{ name: "t", args: { a: 1 }, type: "tool_call" }],
    });
    const prepared = asFixture<Parameters<typeof withoutRefusedArguments>[0]["prepared"]>({
      "Stryker was here!": { kind: "refused" },
    });
    expect(withoutRefusedArguments({ move: unnamedCall, prepared })[0]).toBe(unnamedCall);
  });

  it("strips args of refused calls and drops only content blocks with a refused string id", () => {
    const move = new AIMessage({
      content: asFixture<AIMessage["content"]>([
        { type: "text", text: "note" },
        { type: "tool_use", id: "c-refused", name: "pay", input: { secret: 1 } },
        { type: "tool_use", id: "c-ok", name: "read", input: { x: 2 } },
        { type: "tool_use", id: 99, name: "odd", input: {} },
      ]),
      tool_calls: [
        { id: "c-refused", name: "pay", args: { secret: 1 }, type: "tool_call" },
        { id: "c-ok", name: "read", args: { x: 2 }, type: "tool_call" },
      ],
    });
    const prepared = asFixture<Parameters<typeof withoutRefusedArguments>[0]["prepared"]>({
      "c-refused": { kind: "refused" },
      "c-ok": { kind: "ready" },
      "99": { kind: "refused" },
      "": { kind: "refused" },
    });

    const [shown] = withoutRefusedArguments({ move, prepared }) as [AIMessage];
    expect(shown.tool_calls).toEqual([
      { id: "c-refused", name: "pay", args: {}, type: "tool_call" },
      { id: "c-ok", name: "read", args: { x: 2 }, type: "tool_call" },
    ]);
    expect(shown.content).toEqual([
      { type: "text", text: "note" },
      { type: "tool_use", id: "c-ok", name: "read", input: { x: 2 } },
      { type: "tool_use", id: 99, name: "odd", input: {} },
    ]);

    const stringMove = new AIMessage({
      content: "thinking",
      tool_calls: [{ id: "c-refused", name: "pay", args: { secret: 1 }, type: "tool_call" }],
    });
    const [shownString] = withoutRefusedArguments({ move: stringMove, prepared }) as [AIMessage];
    expect(shownString.content).toBe("thinking");
    expect(shownString.tool_calls?.[0]?.args).toEqual({});
  });
});

describe("refusedUnknownCall", () => {
  it("returns no refusal and no usage when policies are absent, and no refusal when clean under policies", async () => {
    const call = { callId: "c1", tool: "missing", args: { note: "hello" } };
    const hostileArgs = Object.defineProperty({}, "secret", {
      enumerable: true,
      get() {
        throw new Error("should not read args without policies");
      },
    });
    const state = asFixture<Parameters<typeof refusedUnknownCall>[0]>({
      piiTokens: {},
      piiValues: {},
      piiKey: "k",
    });
    expect(
      await refusedUnknownCall(state, asFixture<Parameters<typeof refusedUnknownCall>[1]>({}), {
        ...call,
        args: hostileArgs,
      }),
    ).toEqual({
      refused: undefined,
      usage: [],
    });

    const cleanSet = {
      isEmpty: false,
      policies: [],
      values: [],
      findInKey: () => Promise.resolve({ findings: [], usage: [] }),
      mask: () =>
        Promise.resolve({ masked: { text: "hello", tokens: {}, blocked: [] }, usage: [] }),
      refusalError: () => Promise.resolve(undefined),
    };
    const deps = asFixture<Parameters<typeof refusedUnknownCall>[1]>({
      pii: { withValues: () => ({ withFieldKey: () => cleanSet }) },
    });
    const result = await refusedUnknownCall(state, deps, call);
    expect(result.refused).toBeUndefined();
  });
});

describe("DetectorWait and maskedLine", () => {
  it("pauses a mask when a failure arrives at exactly half its timeout, and not when closing aborted", async () => {
    const clock = new VirtualClock();
    const mask = { detectorTimeout: ms(100) };
    const controller = new AbortController();
    const wait = new DetectorWait(controller.signal);

    const out = await wait.answerOf(clock, mask, {
      ask: async () => {
        await clock.advance(ms(50));
        return MASK_FAILED;
      },
      failed: MASK_FAILED,
      hasFailed: isFailedText,
    });
    expect(out).toBe(MASK_FAILED);
    expect(wait.isPaused(clock, mask)).toBe(true);

    const otherMask = { detectorTimeout: ms(100) };
    const aborting = new AbortController();
    const abortingWait = new DetectorWait(aborting.signal);
    await abortingWait.answerOf(clock, otherMask, {
      ask: async () => {
        await clock.advance(ms(60));
        aborting.abort();
        return MASK_FAILED;
      },
      failed: MASK_FAILED,
      hasFailed: isFailedText,
    });
    expect(abortingWait.isPaused(clock, otherMask)).toBe(false);
  });

  it("short-circuits maskedLine when any mask is paused or returns MASK_FAILED", async () => {
    const clock = new VirtualClock();
    const wait = new DetectorWait(new AbortController().signal);
    const pausedMask = {
      detectorTimeout: ms(100),
      text: () => MASK_FAILED,
      value: vi.fn(() => Promise.resolve("ok")),
      isSyncOnly: false,
    };
    const freshMask = {
      detectorTimeout: ms(100),
      text: () => MASK_FAILED,
      value: vi.fn(() => Promise.resolve("clean")),
      isSyncOnly: false,
    };
    await wait.answerOf(clock, pausedMask, {
      ask: async () => {
        await clock.advance(ms(100));
        return MASK_FAILED;
      },
      failed: MASK_FAILED,
      hasFailed: isFailedText,
    });

    expect(await maskedLine("secret", [freshMask, pausedMask], wait, clock)).toBe(MASK_FAILED);
    expect(freshMask.value).not.toHaveBeenCalled();

    const failingMask = {
      detectorTimeout: ms(100),
      text: () => MASK_FAILED,
      value: vi.fn(() => Promise.resolve(MASK_FAILED)),
      isSyncOnly: false,
    };
    const afterMask = {
      detectorTimeout: ms(100),
      text: () => MASK_FAILED,
      value: vi.fn(() => Promise.resolve("never")),
      isSyncOnly: false,
    };
    expect(await maskedLine("secret", [failingMask, afterMask], wait, clock)).toBe(MASK_FAILED);
    expect(afterMask.value).not.toHaveBeenCalled();
  });
});
