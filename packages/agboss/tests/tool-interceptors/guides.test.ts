/**
 * #1527 — guides and error hooks through one call's interceptor chain: `allow({ guide })` in list
 * order, an `after` hook's `withToolGuide` (taken off before the output is validated), the tool's
 * own guide kept on its output; on a refusal or an error, `@AfterToolError` then `afterAnyToolError`,
 * inner interceptor first, each reading what the one before gave — a rewording, a guide, a block, and
 * a hook that gives anything else stops the call.
 */
import { describe, expect, it } from "vitest";
import {
  AfterTool,
  AfterToolError,
  BeforeTool,
  Tool,
  ToolCallDecision,
  ToolFailureKind,
  ToolInterceptor,
  ToolRefusal,
  withToolGuide,
  type ToolErrorContext,
  type ToolErrorResult,
} from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { McpError } from "../../src/core/error-families/remote-errors.js";
import { toolOf } from "../../src/components/runtime.js";
import { interceptedCall } from "../../src/graph/agent-loop/tool-interception.js";
import { methodsOf } from "../../src/tool-interceptors/assembly.js";
import type { RuntimeToolInterceptor } from "../../src/tool-interceptors/runtime.js";
import type { Class } from "../../src/components/injection.js";
import type { ToolOutput } from "../../src/tools/index.js";
import { ToolCallStopKind } from "../../src/graph/agent-loop/tool-stops.js";

class Query {
  @Text({ prompt: "the order" })
  orderId!: string;
}

class Status {
  @Text({ prompt: "the status" })
  status!: string;
}

@Tool({ name: "order-status", description: "d", effect: "read-only", input: Query, output: Status })
class OrderStatusTool {
  execute({ orderId }: Query): Status | ToolRefusal {
    if (orderId === "gone")
      return ToolRefusal.of({ reason: "archived", guide: "Ask for a newer order" });
    if (orderId === "noted")
      return withToolGuide(Object.assign(new Status(), { status: "ok" }), "own");
    return { status: `status of ${orderId}` };
  }
}

const seen: unknown[] = [];

@ToolInterceptor({ name: "outer-tool-interceptor" })
class OuterInterceptor {
  beforeAnyTool(): ToolCallDecision {
    return ToolCallDecision.allow({ guide: "outer before" });
  }

  afterAnyTool(call: { readonly output: unknown }): unknown {
    return withToolGuide(Object.assign(new Status(), call.output as Status), "outer after");
  }

  afterAnyToolError(error: ToolErrorContext): ToolErrorResult {
    seen.push(["outer", error.kind, error.message, error.isRemote]);
    return { message: `${error.message} (outer)`, guide: "outer error" };
  }
}

@ToolInterceptor({ name: "inner-tool-interceptor" })
class InnerInterceptor {
  @BeforeTool(OrderStatusTool)
  guide(): ToolCallDecision<Query> {
    return ToolCallDecision.allow({ input: { orderId: "7" }, guide: "inner before" });
  }

  @AfterTool(OrderStatusTool)
  keep(status: Status): Status {
    return status;
  }

  @AfterToolError(OrderStatusTool)
  explain(error: ToolErrorContext): ToolErrorResult {
    seen.push(["inner", error.kind, error.message, error.isRemote, error.tool.name, error.callId]);
    return { message: `${error.message} (inner)` };
  }
}

const loaded = (name: string, type: Class, instance: object): RuntimeToolInterceptor => ({
  name,
  instance,
  toolType: OrderStatusTool,
  beforeMethod: methodsOf(type).before.get(OrderStatusTool),
  afterMethod: methodsOf(type).after.get(OrderStatusTool),
  afterErrorMethod: methodsOf(type).afterError.get(OrderStatusTool),
});

const chain = (...more: RuntimeToolInterceptor[]): RuntimeToolInterceptor[] => [
  loaded("outer-tool-interceptor", OuterInterceptor, new OuterInterceptor()),
  loaded("inner-tool-interceptor", InnerInterceptor, new InnerInterceptor()),
  ...more,
];

const call = (interceptors: RuntimeToolInterceptor[], run?: () => Promise<ToolOutput<unknown>>) => {
  const tool = toolOf(new OrderStatusTool());
  return interceptedCall(
    interceptors,
    tool,
    { orderId: "1" },
    (given) => run?.() ?? tool.invoke(given),
    () => undefined,
    { agent: "desk-agent", callId: "call-1" },
  );
};

describe("#1527: guides through a call's chain", () => {
  it("before guides in list order, then the after hooks' — the output the pure DTO", async () => {
    const result = await call(chain());

    expect(result).toEqual({
      kind: "ran",
      output: { kind: "ok", value: { status: "status of 7" } },
      guides: ["outer before", "inner before", "outer after"],
    });
    if (result.kind !== "ran" || result.output.kind !== "ok") throw new Error("ran");
    expect(Object.getOwnPropertySymbols(result.output.value)).toEqual([]);
  });

  it("a hook that gives a guide on an output its tool does not take stops the call", async () => {
    @ToolInterceptor({ name: "bad-tool-interceptor" })
    class BadInterceptor {
      afterAnyTool(): unknown {
        return withToolGuide({ status: 7 }, "never read");
      }
    }

    const result = await call([
      loaded("bad-tool-interceptor", BadInterceptor, new BadInterceptor()),
    ]);

    expect(result).toMatchObject({
      kind: "stopped",
      stop: { kind: ToolCallStopKind.Failed, interceptor: "bad-tool-interceptor" },
    });
  });
});

describe("#1527: the error hooks", () => {
  it("a refusal: @AfterToolError then afterAnyToolError, inner first, each on the text before it; the tool's guide kept", async () => {
    seen.length = 0;
    const refused: ToolOutput<unknown> = { kind: "refused", reason: "archived", guide: "own" };

    const result = await call(chain(), () => Promise.resolve(refused));

    expect(seen).toEqual([
      ["inner", ToolFailureKind.Refused, "archived", false, "order-status", "call-1"],
      ["outer", ToolFailureKind.Refused, "archived (inner)", false],
    ]);
    expect(result).toEqual({
      kind: "ran",
      output: { kind: "refused", reason: "archived (inner) (outer)", guide: "own" },
      guides: ["outer before", "inner before", "outer error"],
    });
  });

  it("an error whose cause chain holds an McpError is remote; its cause stays", async () => {
    seen.length = 0;
    const cause = new Error("wrapped", { cause: new McpError.Unavailable() });
    const failed: ToolOutput<unknown> = { kind: "error", message: "down", cause };

    const result = await call(chain(), () => Promise.resolve(failed));

    expect(seen).toEqual([
      ["inner", ToolFailureKind.Error, "down", true, "order-status", "call-1"],
      ["outer", ToolFailureKind.Error, "down (inner)", true],
    ]);
    expect(result).toMatchObject({
      kind: "ran",
      output: { kind: "error", message: "down (inner) (outer)", cause },
    });
  });

  it("block(reason) from an error hook stops the call; the hooks outside it never run", async () => {
    seen.length = 0;
    @ToolInterceptor({ name: "strict-tool-interceptor" })
    class StrictInterceptor {
      afterAnyToolError(): ToolCallDecision {
        return ToolCallDecision.block("no failures here");
      }
    }

    const result = await call(
      chain(loaded("strict-tool-interceptor", StrictInterceptor, new StrictInterceptor())),
      () => Promise.resolve({ kind: "error", message: "boom" }),
    );

    expect(result).toEqual({
      kind: "stopped",
      stop: {
        kind: ToolCallStopKind.Blocked,
        interceptor: "strict-tool-interceptor",
        reason: "no failures here",
      },
    });
    expect(seen).toEqual([]);
  });

  it.each([
    ["allow()", () => ToolCallDecision.allow()],
    ["reply(…)", () => ToolCallDecision.reply("x")],
    ["nothing", () => undefined],
    ["a message that is no text", () => ({ message: 7 })],
    ["an empty guide", () => ({ message: "m", guide: "" })],
    ["a guide that is no text", () => ({ message: "m", guide: 1 })],
  ])("an error hook that gives %s stops the call, naming the hook", async (_what, give) => {
    @ToolInterceptor({ name: "odd-tool-interceptor" })
    class OddInterceptor {
      afterAnyToolError(): unknown {
        return give();
      }
    }

    const result = await call(
      [loaded("odd-tool-interceptor", OddInterceptor, new OddInterceptor())],
      () => Promise.resolve({ kind: "error", message: "boom" }),
    );

    expect(result).toEqual({
      kind: "stopped",
      stop: {
        kind: ToolCallStopKind.Failed,
        interceptor: "odd-tool-interceptor",
        reason:
          "afterAnyToolError: return { message, guide? } — the text the model reads and a trusted guide — or ToolCallDecision.block(reason)",
      },
    });
  });

  it("a chain with no error hook leaves the failure as it is", async () => {
    @ToolInterceptor({ name: "quiet-tool-interceptor" })
    class QuietInterceptor {
      beforeAnyTool(): ToolCallDecision {
        return ToolCallDecision.allow();
      }
    }
    const failed: ToolOutput<unknown> = { kind: "error", message: "boom" };

    const result = await call(
      [loaded("quiet-tool-interceptor", QuietInterceptor, new QuietInterceptor())],
      () => Promise.resolve(failed),
    );

    expect(result).toEqual({ kind: "ran", output: failed, guides: [] });
  });
});
