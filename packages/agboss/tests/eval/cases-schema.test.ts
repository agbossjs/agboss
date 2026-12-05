/** #888: the JSON Schema of a suite's dataset records, for an editor. */
import { describe, expect, it } from "vitest";
import { evalCasesSchemaOf } from "../../src/eval/suite/cases-schema.js";
import { asFixture } from "../helpers/as-fixture.js";
import { AskWorkflowStart } from "../flow/fixtures/evals.fixture.js";

interface Schema {
  required: string[];
  properties: Record<string, Record<string, unknown>>;
}

describe("evalCasesSchemaOf", () => {
  const schema = asFixture<Schema>(
    evalCasesSchemaOf({ name: "ask-eval-suite", start: AskWorkflowStart }),
  );

  it("a record needs a name; its tier and status are the enums the runtime has", () => {
    expect(schema.required).toEqual(["name"]);
    expect(schema.properties.tier).toEqual({ enum: ["core", "full"] });
    expect(schema.properties.expectedStatus).toEqual({
      enum: ["finished", "paused", "stopped", "cancelled"],
    });
  });

  it("the input, and each turn's, is the start's input DTO", () => {
    const input = schema.properties.input;
    expect(input).toMatchObject({ type: "object", properties: { text: { type: "string" } } });
    const turns = schema.properties.turns as { items: { properties: { input: unknown } } };
    expect(turns.items.properties.input).toEqual(input);
  });

  it("a node suite, which has no start, takes any input", () => {
    const node = asFixture<Schema>(evalCasesSchemaOf({ name: "node-eval-suite" }));
    expect(node.properties.input).toEqual({});
  });
});
