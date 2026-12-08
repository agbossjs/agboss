import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import { jsonSchemaOf, validate } from "../../dto/schema.js";
import {
  declarationOf,
  isFieldMap,
  type InputFieldShape,
} from "../../flow/decorators/declaration.js";
import { isWrapper, Wrapper } from "../../flow/dto-wrappers.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { EvalGiven } from "../suite/node-case.js";

/**
 * Input schemas, DTO validators, and plain-JSON `given` serialization for `agboss eval variants`
 * (#870 AC1, decision 107).
 */

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON schema of one InputFieldShape (DTO class, listOf, optional, historyOf). */
export function shapeSchemaOf(shape: InputFieldShape): unknown {
  if (typeof shape === "function") return jsonSchemaOf(shape);
  if (shape.kind === Wrapper.List)
    return {
      type: "array",
      items: typeof shape.element === "function" ? jsonSchemaOf(shape.element) : {},
    };
  if (shape.kind === Wrapper.History) return jsonSchemaOf(shape.dto);
  return shapeSchemaOf(shape.inner);
}

/** JSON schema of a start or agent input declaration (single shape or named field map). */
export function inputSchemaOf(
  input: InputFieldShape | Readonly<Record<string, InputFieldShape>>,
): unknown {
  if (typeof input === "function" || isWrapper(input)) return shapeSchemaOf(input);
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, shape] of Object.entries(input)) {
    properties[key] = shapeSchemaOf(shape);
    if (typeof shape === "function" || shape.kind !== Wrapper.Optional) required.push(key);
  }
  return { type: "object", properties, required, additionalProperties: false };
}

/** Validates one value against an InputFieldShape without throwing. */
export function isShapeValid(shape: InputFieldShape, value: unknown): boolean {
  if (typeof shape === "function") {
    try {
      validate(shape, value);
      return true;
    } catch {
      return false;
    }
  }
  if (shape.kind === Wrapper.List) {
    const { element } = shape;
    return (
      Array.isArray(value) &&
      typeof element === "function" &&
      (value as readonly unknown[]).every((item) => isShapeValid(element, item))
    );
  }
  if (shape.kind === Wrapper.History) return isShapeValid(shape.dto, value);
  return value === undefined || isShapeValid(shape.inner, value);
}

/** Validates an agent's input against its declared input shape (or non-empty text if none). */
export function agentValidatorOf(target: Class): {
  readonly inputSchema: unknown;
  readonly isInputValid: (value: unknown) => boolean;
} {
  const declaration = declarationOf(target);
  const input = declaration?.kind === ComponentKind.Agent ? declaration.options.input : undefined;
  if (input === undefined)
    return {
      inputSchema: { type: "string", minLength: 1 },
      isInputValid: (value) => typeof value === "string" && value.trim().length > 0,
    };
  if (!isFieldMap(input))
    return {
      inputSchema: shapeSchemaOf(input),
      isInputValid: (value) => isShapeValid(input, value),
    };
  const entries = Object.entries(input);
  return {
    inputSchema: inputSchemaOf(input),
    isInputValid: (value) =>
      isRecord(value) && entries.every(([key, shape]) => isShapeValid(shape, value[key])),
  };
}

/** Serializes a case's `given` world state into plain JSON (resolving class references to names). */
export function plainGivenOf(given: EvalGiven | undefined): unknown {
  if (given === undefined) return undefined;
  return {
    ...(given.now === undefined
      ? {}
      : { now: given.now instanceof Date ? given.now.toISOString() : given.now }),
    ...(given.seed === undefined ? {} : { seed: given.seed }),
    ...(given.tools === undefined
      ? {}
      : { tools: given.tools.map(({ tool, returns }) => ({ tool: nameOf(tool), returns })) }),
    ...(given.mcp === undefined
      ? {}
      : {
          mcp: given.mcp.map(({ server, tool, returns }) => ({
            server: nameOf(server),
            tool,
            returns,
          })),
        }),
    ...(given.rag === undefined
      ? {}
      : { rag: given.rag.map(({ rag, returns }) => ({ rag: nameOf(rag), returns })) }),
    ...(given.a2a === undefined
      ? {}
      : { a2a: given.a2a.map(({ agent, returns }) => ({ agent: nameOf(agent), returns })) }),
  };
}
