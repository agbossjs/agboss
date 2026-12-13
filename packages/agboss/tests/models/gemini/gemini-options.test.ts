/** #1518: the call options a caller binds — `tool_choice` as `toolConfig`, `response_format` as the answer's schema. */
import { describe, expect, it } from "vitest";
import { structuredGenerationOf, toolConfigOf } from "../../../src/models/gemini/gemini-options.js";

const config = (mode: string, names?: string[]) => ({
  toolConfig: {
    functionCallingConfig: names === undefined ? { mode } : { mode, allowedFunctionNames: names },
  },
});
const failureOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    return (error as Error).message;
  }
  return "no failure";
};

describe("#1518: tool_choice", () => {
  it.each([
    ["none given", {}],
    ["undefined", { tool_choice: undefined }],
    ["auto", { tool_choice: "auto" }],
  ])("%s leaves the model to choose: no toolConfig", (_name, options) => {
    expect(toolConfigOf(options)).toStrictEqual({});
  });

  it("none forbids calls", () => {
    expect(toolConfigOf({ tool_choice: "none" })).toStrictEqual(config("NONE"));
  });

  it.each(["any", "required"])("%s asks for some call, none in particular", (choice) => {
    expect(toolConfigOf({ tool_choice: choice })).toStrictEqual(config("ANY"));
  });

  it.each([
    ["a name", "lookup"],
    ["a function object", { type: "function", function: { name: "lookup" } }],
    ["an object with a name", { type: "tool", name: "lookup" }],
  ])("%s forces that tool", (_name, choice) => {
    expect(toolConfigOf({ tool_choice: choice })).toStrictEqual(config("ANY", ["lookup"]));
  });

  it("the function's name wins over the object's own", () => {
    expect(
      toolConfigOf({ tool_choice: { function: { name: "inner" }, name: "outer" } }),
    ).toStrictEqual(config("ANY", ["inner"]));
  });

  it.each([
    ["a number", 3],
    ["null", null],
    ["a list", ["lookup"]],
    ["an object with no name", { type: "function" }],
    ["an object whose function has no name", { function: {} }],
    ["an object whose name is no text", { name: 3 }],
    ["an object whose function name is no text", { function: { name: 3 } }],
  ])("%s cannot be read", (_name, choice) => {
    expect(failureOf(() => toolConfigOf({ tool_choice: choice }))).toBe(
      "a Gemini call cannot read its tool_choice",
    );
  });
});

describe("#1518: response_format", () => {
  const schema = { type: "object", properties: { a: { type: "string" } } };

  it("none asks nothing", () => {
    expect(structuredGenerationOf({})).toStrictEqual({});
  });

  it("a json_schema asks for JSON that follows the schema", () => {
    expect(
      structuredGenerationOf({
        response_format: { type: "json_schema", json_schema: { name: "x", schema } },
      }),
    ).toStrictEqual({ responseMimeType: "application/json", responseJsonSchema: schema });
  });

  it.each([
    ["a json_object", { type: "json_object" }],
    ["a json_schema with no schema", { type: "json_schema", json_schema: { name: "x" } }],
    ["a json_schema with no holder", { type: "json_schema" }],
    ["a json_schema whose holder is no object", { type: "json_schema", json_schema: "s" }],
    [
      "a json_schema whose schema is no object",
      { type: "json_schema", json_schema: { schema: "s" } },
    ],
  ])("%s asks for JSON, with no schema to follow", (_name, format) => {
    expect(structuredGenerationOf({ response_format: format })).toStrictEqual({
      responseMimeType: "application/json",
    });
  });

  it.each([
    ["a text format", { type: "text" }],
    ["a format with no type", {}],
    ["a name", "json"],
    ["a list", []],
    ["null", null],
  ])("%s is refused", (_name, format) => {
    expect(failureOf(() => structuredGenerationOf({ response_format: format }))).toBe(
      "a Gemini call reads response_format of type json_schema or json_object only",
    );
  });
});
