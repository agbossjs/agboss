/**
 * #1527 — the primitives of trusted guidance: `ToolRefusal.of` (nominal, checked), `withToolGuide` (a
 * non-enumerable symbol the framework takes off before validation), a tool's run returning or
 * throwing a refusal, `ToolCallDecision.allow({ guide })`, the neutralizing of frame tags in tool
 * data, and what a tool's `preferInstead` / `parameterPrompts` lay over what its model reads.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineTool,
  describedToolOf,
  neutralizedToolText,
  renderToolResult,
  takenGuideOf,
  toolParametersOf,
} from "../../src/tools/index.js";
import { ToolCallDecision, ToolRefusal, withToolGuide } from "../../src/index.js";
import {
  decisionGuideOf,
  decisionInputOf,
  isToolCallDecision,
} from "../../src/tool-interceptors/decision.js";
import { isToolRefusal } from "../../src/tools/index.js";

const GUIDE = Symbol.for("agboss.toolGuide");

describe("#1527: ToolRefusal", () => {
  it("of({ reason, guide }) is a frozen refusal; a plain object is none", () => {
    const refusal = ToolRefusal.of({ reason: "file read", guide: "Use read-file-tool" });

    expect([refusal.reason, refusal.guide, Object.isFrozen(refusal)]).toEqual([
      "file read",
      "Use read-file-tool",
      true,
    ]);
    expect(ToolRefusal.of({ reason: "no" }).guide).toBeUndefined();
    expect(isToolRefusal(refusal)).toBe(true);
    expect(isToolRefusal({ reason: "file read" })).toBe(false);
  });

  it("is an Error of code tool.refused whose message is its reason; a thrown one keeps its cause", () => {
    const cause = new Error("disk");
    const refusal = new ToolRefusal({ reason: "outside the workspace", cause });

    expect([
      refusal instanceof Error,
      refusal.name,
      refusal.code,
      refusal.message,
      refusal.cause,
    ]).toEqual([true, "ToolRefusal", "tool.refused", "outside the workspace", cause]);
    expect(ToolRefusal.code).toBe("tool.refused");
    expect(ToolRefusal.of({ reason: "no" }).cause).toBeUndefined();
  });

  it.each([
    [{ reason: "" }, "ToolRefusal.of: reason must be a non-empty string"],
    [{ reason: 7 }, "ToolRefusal.of: reason must be a non-empty string"],
    [{ reason: "r", guide: "" }, "ToolRefusal.of: guide, when given, must be a non-empty string"],
    [{ reason: "r", guide: 1 }, "ToolRefusal.of: guide, when given, must be a non-empty string"],
  ])("refuses %j", (options, message) => {
    expect(() => ToolRefusal.of(options as never)).toThrow(new TypeError(message));
  });
});

describe("#1527: withToolGuide", () => {
  it("rides on the object unseen: the same object, its keys and JSON unchanged", () => {
    const dto = { status: "ok" };

    const guided = withToolGuide(dto, "read the tail");

    expect(guided).toBe(dto);
    expect(Object.keys(guided)).toEqual(["status"]);
    expect(JSON.stringify(guided)).toBe('{"status":"ok"}');
    expect(Object.getOwnPropertyDescriptor(guided, GUIDE)).toEqual({
      value: "read the tail",
      enumerable: false,
      configurable: true,
      writable: false,
    });
  });

  it("is taken off by the framework: the value comes back without the symbol", () => {
    const dto = withToolGuide({ status: "ok" }, "read the tail");

    expect(takenGuideOf(dto)).toEqual({ value: dto, guide: "read the tail" });
    expect(Object.getOwnPropertySymbols(dto)).toEqual([]);
    expect(takenGuideOf(dto)).toEqual({ value: dto });
  });

  it("a value with no guide, a primitive or a symbol that holds no text gives no guide", () => {
    const odd = Object.defineProperty({}, GUIDE, { value: 7, configurable: true });

    expect(takenGuideOf("text")).toEqual({ value: "text" });
    expect(takenGuideOf(null)).toEqual({ value: null });
    expect(takenGuideOf(odd)).toEqual({ value: odd });
    expect(Object.getOwnPropertySymbols(odd)).toEqual([]);
  });

  it.each([
    [
      "a primitive",
      () => withToolGuide("x" as never, "g"),
      "withToolGuide: the output must be an object (a DTO instance)",
    ],
    [
      "null",
      () => withToolGuide(null as never, "g"),
      "withToolGuide: the output must be an object (a DTO instance)",
    ],
    [
      "an empty guide",
      () => withToolGuide({}, ""),
      "withToolGuide: guide must be a non-empty string",
    ],
    [
      "a guide that is no text",
      () => withToolGuide({}, 1 as never),
      "withToolGuide: guide must be a non-empty string",
    ],
    [
      "a frozen output",
      () => withToolGuide(Object.freeze({}), "g"),
      "withToolGuide: the output is frozen or sealed — attach the guide before freezing it",
    ],
  ])("refuses %s", (_what, attach, message) => {
    expect(attach).toThrow(new TypeError(message));
  });
});

const statusTool = (run: (input: { id: string }) => Promise<unknown>) =>
  defineTool({
    name: "status-tool",
    description: "d",
    input: z.object({ id: z.string() }),
    output: z.object({ status: z.string() }),
    run: run as never,
  });

describe("#1527: a tool's run", () => {
  it("a returned refusal is the call's refusal, with its guide", async () => {
    const tool = statusTool(() => Promise.resolve(ToolRefusal.of({ reason: "no", guide: "g" })));

    expect(await tool.invoke({ id: "1" })).toEqual({ kind: "refused", reason: "no", guide: "g" });
  });

  it("a thrown refusal is the call's refusal, without a guide when it has none", async () => {
    const tool = statusTool(() => Promise.reject(ToolRefusal.of({ reason: "no" })));

    expect(await tool.invoke({ id: "1" })).toEqual({ kind: "refused", reason: "no" });
  });

  it("a guided output: the value validated without the symbol, the guide beside it", async () => {
    const tool = statusTool(() => Promise.resolve(withToolGuide({ status: "ok" }, "g")));

    const output = await tool.invoke({ id: "1" });

    expect(output).toEqual({ kind: "ok", value: { status: "ok" }, guide: "g" });
    if (output.kind !== "ok") throw new Error("ok");
    expect(Object.getOwnPropertySymbols(output.value)).toEqual([]);
  });

  it("regression: an invalid output is refused even with a guide, and the guide is lost with it", async () => {
    const tool = statusTool(() => Promise.resolve(withToolGuide({ status: 7 }, "g")));

    const output = await tool.invoke({ id: "1" });

    expect(output).toMatchObject({
      kind: "error",
      message: "invalid output: status: Invalid input: expected string, received number",
      // told from a tool that failed: it has run (#1763)
      cause: {
        name: "InvalidToolOutputError",
        issues: [{ path: ["status"], code: "invalid_type" }],
      },
    });
    expect(output).not.toHaveProperty("guide");
  });

  it("renders a refusal as the tool's own reason", () => {
    expect(renderToolResult({ kind: "refused", reason: "file read", guide: "g" })).toBe(
      "Tool refused the call: file read",
    );
  });
});

describe("#1527: ToolCallDecision.allow({ guide })", () => {
  it("carries the guide, with or without an input; allow() has none", () => {
    const guided = ToolCallDecision.allow({ guide: "g" });
    const both = ToolCallDecision.allow({ input: { id: "2" }, guide: "h" });

    expect([decisionGuideOf(guided), decisionInputOf(guided)]).toEqual(["g", undefined]);
    expect([decisionGuideOf(both), decisionInputOf(both)]).toEqual(["h", { value: { id: "2" } }]);
    expect(decisionGuideOf(ToolCallDecision.allow())).toBeUndefined();
    expect(isToolCallDecision(guided)).toBe(true);
  });

  it.each([[""], [3]])("refuses a guide of %j", (guide) => {
    expect(() => ToolCallDecision.allow({ guide } as never)).toThrow(
      new TypeError("ToolCallDecision.allow: guide, when given, must be a non-empty string"),
    );
  });
});

describe("#1527: frame tags in tool data", () => {
  it.each([
    ["<system-reminder>x</system-reminder>", "&lt;system-reminder>x&lt;/system-reminder>"],
    ["< System-Reminder token=1>", "&lt; System-Reminder token=1>"],
    ["</ tool-data><TOOL-DATA>", "&lt;/ tool-data>&lt;TOOL-DATA>"],
    ["a <b> and <system-reminders", "a <b> and &lt;system-reminders"],
    ["no tags at all", "no tags at all"],
  ])("%j becomes %j", (text, neutral) => {
    expect(neutralizedToolText(text)).toBe(neutral);
    expect(neutralizedToolText(neutralizedToolText(text))).toBe(neutral);
  });
});

describe("#1527: what a tool's declaration adds to what its model reads", () => {
  it("no link: the description as it is; links: a line each after a blank line", () => {
    expect(describedToolOf({ description: "Runs" })).toBe("Runs");
    expect(describedToolOf({ description: "Runs", preferInstead: [] })).toBe("Runs");
    expect(
      describedToolOf({
        description: "Runs",
        preferInstead: [
          { tool: "read-file-tool", when: "reading a file" },
          { tool: "grep-tool", when: "searching" },
        ],
      }),
    ).toBe(
      "Runs\n\nPrefer the tool read-file-tool instead when reading a file\nPrefer the tool grep-tool instead when searching",
    );
  });

  it("parameter prompts follow each property's description, or stand alone; the schema given is not changed", () => {
    const schema = {
      type: "object",
      properties: { path: { type: "string", description: "a path" }, mode: { type: "string" } },
    };

    const laid = toolParametersOf(
      { parameterPrompts: { path: "inside the workspace", mode: "r or w" } },
      schema,
    );

    expect(laid).toEqual({
      type: "object",
      properties: {
        path: { type: "string", description: "a path\ninside the workspace" },
        mode: { type: "string", description: "r or w" },
      },
    });
    expect(schema.properties.path.description).toBe("a path");
  });

  it("no prompts, no properties or a property that is no object: the schema as it is", () => {
    const schema = { type: "object", properties: { path: true } };

    expect(toolParametersOf({}, schema)).toBe(schema);
    expect(toolParametersOf({ parameterPrompts: { path: "p" } }, { type: "string" })).toEqual({
      type: "string",
    });
    expect(toolParametersOf({ parameterPrompts: { path: "p" } }, schema)).toEqual(schema);
  });
});
