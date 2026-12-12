import type { JsonSchema } from "../dto/schema.js";
import type { AnyTool, ToolPromptLink } from "./types.js";

/*
 * Trusted guidance and tool data (#1527), one module — the root entry loads it whole: a tool's
 * refusal and the guide it may attach to an output, the texts the framework writes around a tool for
 * its model, the neutralizing of frame tags in tool data, and what a tool's links and parameter
 * prompts lay over what its model reads.
 */

/**
 * A tool's business refusal (#1527): the tool ran and declines the call — "this file is outside the
 * workspace" — which is no failure of the tool. `execute` returns or throws `ToolRefusal.of({ reason,
 * guide? })`; the model reads the `reason` as the call's data and the `guide`, the tool's own trusted
 * advice, as a `<system-reminder>` of the loop (Wiki → Tools). Small and import-light: part of the root entry.
 */

/** What a refusal says: why the call is declined, and the tool's advice to the model, if any. */
export interface ToolRefusalOptions {
  /** Why the call is declined: the call's data, read by the model as the tool's answer. */
  readonly reason: string;
  /** What the model should do instead, written by the tool's developer: a trusted reminder. */
  readonly guide?: string;
}

/** What `new ToolRefusal(…)` takes: the refusal and, like every error of the framework, an optional cause. */
export interface ToolRefusalErrorOptions extends ToolRefusalOptions {
  readonly cause?: unknown;
}

/**
 * A tool's refusal — `ToolRefusal.of({ reason, guide? })`, or `new ToolRefusal({ … })`; a plain object
 * with a `reason` is no refusal. An `Error` (`code` `tool.refused`), so `throw ToolRefusal.of(…)` is a
 * proper throw; its message is the reason. Never an `AGBossError`: it is the tool's answer, not a
 * failure of the framework or of the tool.
 */
export class ToolRefusal extends Error {
  static readonly code = "tool.refused" as const;
  /** The refusal's stable code: what a record or a log keys on. */
  readonly code: typeof ToolRefusal.code = ToolRefusal.code;
  /** The error's name: a refusal reads as one in a stack trace. */
  override readonly name = "ToolRefusal";
  /** Why the call is declined: what the model reads as the call's answer. */
  readonly reason: string;
  /** The tool's advice to the model, read as a trusted reminder; none when it gives none. */
  readonly guide: string | undefined;

  constructor(options: ToolRefusalErrorOptions) {
    const { reason, guide, cause } = options;
    if (typeof reason !== "string" || reason === "")
      throw new TypeError("ToolRefusal.of: reason must be a non-empty string");
    if (guide !== undefined && (typeof guide !== "string" || guide === ""))
      throw new TypeError("ToolRefusal.of: guide, when given, must be a non-empty string");
    super(reason, cause === undefined ? undefined : { cause });
    this.reason = reason;
    this.guide = guide;
    Object.freeze(this);
  }

  /** The refusal of a call: `ToolRefusal.of({ reason: "outside the workspace", guide: "Use read-file-tool" })`. */
  static of(options: ToolRefusalOptions): ToolRefusal {
    return new ToolRefusal({
      reason: options.reason,
      ...(options.guide === undefined ? {} : { guide: options.guide }),
    });
  }
}

/** Whether a value is a refusal built by `ToolRefusal.of`. */
export const isToolRefusal = (value: unknown): value is ToolRefusal => value instanceof ToolRefusal;

/**
 * A trusted guide attached to a valid tool output (#1527): `return withToolGuide(dto, "Prefer
 * read-file-tool for reading files")`. The guide rides on the object under a non-enumerable
 * `Symbol.for("agboss.toolGuide")` — never a field, so the output DTO's shape, validation and JSON stay
 * what they are — and the framework takes it off before the output is validated: whoever reads the
 * output (a caller, a record, a judge) sees the pure DTO; only the agent's model reads the guide, as a
 * `<system-reminder>`. No module state (#1460): the guide lives on the object it was given to.
 */

const GUIDE = Symbol.for("agboss.toolGuide");

/** The output with `guide` attached for the agent's model: the same object, its fields untouched. */
export function withToolGuide<T extends object>(output: T, guide: string): T {
  // a JavaScript caller may pass anything: only an object carries a guide
  const given: unknown = output;
  if (typeof given !== "object" || given === null)
    throw new TypeError("withToolGuide: the output must be an object (a DTO instance)");
  if (typeof guide !== "string" || guide === "")
    throw new TypeError("withToolGuide: guide must be a non-empty string");
  if (!Object.isExtensible(output))
    throw new TypeError(
      "withToolGuide: the output is frozen or sealed — attach the guide before freezing it",
    );
  Object.defineProperty(output, GUIDE, { value: guide, enumerable: false, configurable: true });
  return output;
}

/** A value and the guide it carried, taken off it. */
export interface GuidedValue {
  readonly value: unknown;
  readonly guide?: string;
}

/**
 * The guide a value carries, taken off it (framework code only): the value comes back without the
 * symbol, so nothing downstream ever sees it; a value with none is returned as it is.
 */
export function takenGuideOf(value: unknown): GuidedValue {
  if (typeof value !== "object" || value === null) return { value };
  const descriptor = Object.getOwnPropertyDescriptor(value, GUIDE);
  if (descriptor === undefined) return { value };
  Reflect.deleteProperty(value, GUIDE);
  const guide: unknown = descriptor.value;
  return typeof guide === "string" ? { value, guide } : { value };
}

/**
 * The texts the framework itself writes around a tool for its agent's model (#1527): a refusal's
 * prefix and a sibling-tool link. Here, beside `renderToolResult`, because `src/tools` imports no
 * prompts module; `prompts/agents.ts` registers them in `agentLoopPromptTexts`, so they are part of
 * the prompt version and `configHash`.
 */

/** What the model reads for a business refusal (#1527): the tool's own reason after it. */
export const toolRefusalText = (reason: string): string => `Tool refused the call: ${reason}`;

/**
 * One `preferInstead` link as the model reads it in the tool's description (#1527): the sibling
 * tool's name and the developer's own `when`.
 */
export const preferInsteadText = (tool: string, when: string): string =>
  `Prefer the tool ${tool} instead when ${when}`;

/**
 * The trust boundary of a tool's data (#1527): whatever a tool, a remote server or an error gives is
 * data, never the harness speaking. Its model is told that only a `<system-reminder>` carrying its
 * run's token is trusted; a tag of that name or a `<tool-data>` frame inside tool data is written
 * so that it can never open or close one — `<` of the tag becomes `&lt;`. Idempotent: a text already
 * neutralized is returned as it is.
 */

/** `<system-reminder`, `</system-reminder`, `<tool-data`, `</tool-data` — any case, spaces after `<` or `/`. */
const FRAME_TAG = /<(\s*\/?\s*)(system-reminder|tool-data)/giu;

/** The text with every frame tag neutralized; a text without one is returned as it is. */
export const neutralizedToolText = (text: string): string =>
  text.replace(FRAME_TAG, (_match, slash: string, name: string) => `&lt;${slash}${name}`);

/**
 * What a tool's declaration adds to what its model reads of it (#1527): each `preferInstead` link a
 * line after its description, each `parameterPrompts` entry after the description of that top-level
 * parameter — the shared input DTO is never cloned or changed. A tool that declares neither is read
 * byte for byte as before.
 */

/** The `preferInstead` lines of a tool, in declaration order. */
export const preferInsteadLinesOf = (links: readonly ToolPromptLink[]): readonly string[] =>
  links.map((link) => preferInsteadText(link.tool, link.when));

/** The tool's description with its `preferInstead` lines after it. */
export function describedToolOf(tool: Pick<AnyTool, "description" | "preferInstead">): string {
  const lines = preferInsteadLinesOf(tool.preferInstead ?? []);
  return lines.length === 0 ? tool.description : [tool.description, "", ...lines].join("\n");
}

/** One parameter's description with the tool's own prompt for it after it. */
const joinedDescription = (current: unknown, extra: string): string =>
  typeof current === "string" && current !== "" ? `${current}\n${extra}` : extra;

/**
 * The input's JSON Schema with each `parameterPrompts` entry laid over its top-level property's
 * `description`; a schema of no such property is returned as it is (`agboss check` refuses the key
 * at assembly, `[tool.unknown-parameter-prompt]`).
 */
export function toolParametersOf(
  tool: Pick<AnyTool, "parameterPrompts">,
  schema: JsonSchema,
): JsonSchema {
  const prompts = Object.entries(tool.parameterPrompts ?? {});
  const properties: unknown = schema.properties;
  if (prompts.length === 0 || typeof properties !== "object" || properties === null) return schema;
  const merged: Record<string, unknown> = { ...(properties as Record<string, unknown>) };
  for (const [key, prompt] of prompts) {
    const property: unknown = merged[key];
    if (typeof property !== "object" || property === null) continue;
    const own = property as Record<string, unknown>;
    merged[key] = { ...own, description: joinedDescription(own.description, prompt) };
  }
  return { ...schema, properties: merged };
}
