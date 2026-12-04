import type { ToolDefinition } from "@langchain/core/language_models/base";
import type { BaseChatModelCallOptions } from "@langchain/core/language_models/chat_models";
import type { FileDto } from "../../dto/standard/file.js";
import { jsonSchemaOf, validate } from "../../dto/schema.js";
import {
  answerFilesOf,
  mapFileFields,
  pickingMapper,
  shownAnswerOf,
  withPickedFiles,
  type FilePicker,
} from "../../files/answer-files.js";
import type { DtoClass } from "../../dto/types.js";
import { answerToolName } from "../analyse/rules/models.js";
import { Wrapper, type OutputShape } from "../dto-wrappers.js";
import { withSortedKeys } from "./json.js";

/**
 * How an agent with `output` answers (#272 S6): one answer tool per allowed class,
 * `answer-<kebab of the DTO class>`, next to its own tools. The step ends when the model calls
 * exactly one answer tool and no regular tool in that message; the variant is the tool's name,
 * never the shape. A list output answers `{ items: [...] }`; a list of `oneOf` classes may call
 * several answer tools in one message, their items joined in call order.
 */

/** One answer tool: its name, the class it answers with, and its definition as the model sees it. */
export interface AnswerTool {
  readonly name: string;
  readonly dto: DtoClass;
  readonly definition: ToolDefinition;
}

/** What an agent's answers are checked against. */
export interface AnswerTools {
  readonly tools: readonly AnswerTool[];
  /** The output is a list: each answer carries `items`. */
  readonly isList: boolean;
  /** The output is a `oneOf` (or a list of one): the value carries its class. */
  readonly hasVariants: boolean;
}

export const NO_ANSWER_TOOLS: AnswerTools = { tools: [], isList: false, hasVariants: false };

/** What an answer tool says it is for — framework text the model reads (fingerprinted, #120). */
export const answerToolDescription = (dtoName: string, isList: boolean): string =>
  `Finish with your answer as ${dtoName}${isList ? " items" : ""}`;

const answerDefinition = (
  name: string,
  dto: DtoClass,
  isList: boolean,
  isPicking: boolean,
): ToolDefinition => {
  // a file in the answer is picked by its number (#899 §8), never written as a descriptor
  const schema = isPicking ? withPickedFiles(dto, jsonSchemaOf(dto)) : jsonSchemaOf(dto);
  const parameters = isList
    ? {
        type: "object",
        properties: { items: { type: "array", items: schema } },
        required: ["items"],
      }
    : schema;
  return {
    type: "function",
    function: {
      name,
      description: answerToolDescription(dto.name, isList),
      parameters: withSortedKeys(parameters),
    },
  };
};

/** The DTO classes an `output` answers in: itself, its variants, or its list's element. */
export const classesOf = (output: OutputShape): readonly DtoClass[] => {
  if (typeof output === "function") return [output];
  if (output.kind === Wrapper.OneOf) return output.variants;
  return classesOf(output.element);
};

/**
 * The answer tools of an agent's `output`; none for a text agent. `isPickingFiles`: the answer's files
 * are picked by number from the ones the agent saw (`AnswerFiles.SeenInVisit`, #899 §8).
 */
export function answerToolsOf(
  output: OutputShape | undefined,
  isPickingFiles = false,
): AnswerTools {
  if (output === undefined) return NO_ANSWER_TOOLS;
  const isList = typeof output !== "function" && output.kind === Wrapper.List;
  const classes = classesOf(output);
  return {
    tools: classes.map((dto) => {
      const name = answerToolName(dto);
      return { name, dto, definition: answerDefinition(name, dto, isList, isPickingFiles) };
    }),
    isList,
    hasVariants: classes.length > 1,
  };
}

/** One call of an answer tool. */
export interface AnswerCall {
  readonly tool: AnswerTool;
  readonly args: Readonly<Record<string, unknown>>;
}

/** A checked answer: its value (a list's items as `{ variant, value }` when it has variants). */
export interface AgentAnswer {
  readonly value: unknown;
  readonly variant?: string;
}

/**
 * A valid reading: the answer, and the name of the agent's answer tool each value
 * was answered with — one for a single answer, one per item of a list (#262 S125: a judge's
 * `variant` is that tool's class, never guessed from the value's shape).
 */
export interface ValidAnswerReading {
  readonly kind: "valid";
  readonly answer: AgentAnswer;
  readonly answeredWith: readonly string[];
  /** The answer as it may be shown to a guardrail or a record: its files as `redactedFileOf` shows them (#899 §0). */
  readonly shown: unknown;
  /** The files in the answer (#899 §8), in order. */
  readonly files: readonly FileDto[];
}

export type AnswerReading =
  ValidAnswerReading | { readonly kind: "invalid"; readonly problem: string };

const problemOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The name of a call's answer tool: the variant a value was answered with (#1465: a name, never a position, so a checkpoint survives a reordered or extended `oneOf`). */
const variantOf = (call: AnswerCall): string => call.tool.name;

/** One answer value: files picked by number when a picker is given, then validated; its files and its shown form. */
function checkedValue(tool: AnswerTool, raw: unknown, picker: FilePicker | undefined) {
  const given = picker === undefined ? raw : mapFileFields(tool.dto, raw, pickingMapper(picker));
  const value = validate(tool.dto, given);
  return { value, files: answerFilesOf(tool.dto, value), shown: shownAnswerOf(tool.dto, value) };
}

/**
 * Checks one or more answer calls of a message against the agent's output. With a `picker` the answer's
 * files are numbers of the files the agent saw (#899 §8) and are mapped back to their descriptors.
 */
export function readAnswer(
  tools: AnswerTools,
  calls: readonly AnswerCall[],
  picker?: FilePicker,
): AnswerReading {
  try {
    if (!tools.isList) {
      const [only] = calls;
      if (only === undefined) return { kind: "invalid", problem: "no answer tool was called" };
      const { value, files, shown } = checkedValue(only.tool, only.args, picker);
      return {
        kind: "valid",
        answer: tools.hasVariants ? { value, variant: only.tool.dto.name } : { value },
        answeredWith: [variantOf(only)],
        shown,
        files,
      };
    }
    const items = calls.flatMap((call) => itemsOf(call).map((item) => ({ call, item })));
    const checked = items.map(({ call, item }) => ({
      call,
      ...checkedValue(call.tool, item, picker),
    }));
    const value = checked.map(({ call, value: item }) =>
      tools.hasVariants ? { variant: call.tool.dto.name, value: item } : item,
    );
    const shown = checked.map(({ call, shown: item }) =>
      tools.hasVariants ? { variant: call.tool.dto.name, value: item } : item,
    );
    const answeredWith = items.map(({ call }) => variantOf(call));
    return {
      kind: "valid",
      answer: { value },
      answeredWith,
      shown,
      files: checked.flatMap(({ files }) => files),
    };
  } catch (error) {
    return { kind: "invalid", problem: problemOf(error) };
  }
}

function itemsOf(call: AnswerCall): readonly unknown[] {
  const { items } = call.args;
  if (!Array.isArray(items)) throw new Error(`${call.tool.name}: "items" must be a list`);
  return items;
}

/** What deciding an agent's tool binding reads of it (#649): its own tools and its answer tools. */
export interface AnsweringAgent {
  readonly tools: readonly unknown[];
  readonly answerTools: AnswerTools;
}

/** What the agent's tools are bound with (#649): the call options every model call of it carries. */
export type ToolBinding = Partial<BaseChatModelCallOptions> & {
  /** OpenAI's field: `false` — at most one tool call in the model's move. */
  readonly parallel_tool_calls?: boolean;
};

/**
 * Whether the agent answers with exactly one call (#649): its only tools are its answer tools and
 * its output is not a list of variants (which may call several answer tools in one move, S6).
 */
export function answersWithOneCall(agent: AnsweringAgent): boolean {
  const { answerTools } = agent;
  const severalAllowed = answerTools.isList && answerTools.hasVariants;
  return agent.tools.length === 0 && answerTools.tools.length > 0 && !severalAllowed;
}

/**
 * The binding of an agent's tools (#649). An agent that answers with one call has nothing to call in
 * parallel: OpenAI-compatible servers get `parallel_tool_calls: false`, so a model cannot answer
 * three times in one move (OpenAI's models do by default, and every such move is refused). Any other
 * agent's tools are bound as they are — parallel calls of its own tools are its loop's to run.
 */
export const toolBindingOf = (agent: AnsweringAgent): ToolBinding =>
  answersWithOneCall(agent) ? { parallel_tool_calls: false } : {};
