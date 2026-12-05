import { ExecutionStatus } from "../../app/types.js";
import { jsonSchemaOf, type JsonSchema } from "../../dto/schema.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { EvalTier } from "./tier.js";
import type { EvalSuiteMeta } from "./eval-suite.decorator.js";

/**
 * The JSON Schema of a suite's dataset records (#888): `.agboss/schemas/<suite>.eval-cases.schema.json`, for an editor to
 * check a `casesFrom` file as it is written. A record is a case as data: its `input` (and each turn's) is the start's input
 * DTO when the start takes one; the fields that hold a class or a function (`tools`, `judges`, the hooks) are not data and
 * are not in it. It is guidance for an editor: the loader and the gate read the records themselves.
 */

const TEXT = { type: "string" } as const;
const OBJECT = { type: "object" } as const;

/** What a start's `input` accepts, as a schema: its DTO's when it is one, any value otherwise (a list or a map of fields). */
function inputSchemaOf(meta: Pick<EvalSuiteMeta, "start">): JsonSchema {
  if (meta.start === undefined) return {};
  const declaration = declarationOf(meta.start);
  if (declaration?.kind !== ComponentKind.WorkflowStart) return {};
  const { input } = declaration.options;
  return typeof input === "function" ? jsonSchemaOf(input) : {};
}

/** The schema of one record of the suite's datasets. */
export function evalCasesSchemaOf(
  meta: Pick<EvalSuiteMeta, "name" | "start">,
): Readonly<Record<string, unknown>> {
  const input = inputSchemaOf(meta);
  const pauses = { type: "array", items: OBJECT } as const;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: `${meta.name}: one case of a dataset`,
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", minLength: 1 },
      tier: { enum: Object.values(EvalTier) },
      tags: { type: "array", items: TEXT },
      cohorts: OBJECT,
      isInvariant: { type: "boolean" },
      security: { type: "boolean" },
      tenant: {},
      execution: {},
      input,
      pauses,
      turns: {
        type: "array",
        minItems: 1,
        items: { type: "object", required: ["input"], properties: { input, pauses } },
      },
      history: { type: "array", items: OBJECT },
      variants: { type: "array", items: OBJECT },
      expectedStatus: { enum: Object.values(ExecutionStatus) },
      expectedError: {
        oneOf: [TEXT, { type: "object", required: ["code"], properties: { code: TEXT } }],
      },
      retrieval: OBJECT,
      given: OBJECT,
      expected: OBJECT,
    },
  };
}
