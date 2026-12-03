import type { DtoClass } from "../dto/types.js";
import type { Surrogates } from "../pii/surrogate/index.js";
import type { EvalCaseDraft } from "./case-from-execution.js";
import type { EvalDraft } from "./seed/draft.js";

/**
 * The hook the case generators call (#885): a draft made from masked history (`agboss generate eval-case
 * --from-execution`, #870's seed drafts, #1030's mined traces) goes through the trace's surrogates
 * before anything is written, so the file holds synthetic values that pass the DTOs' checks and no
 * raw or masked text. The generator knows the DTOs of its application and passes them by component
 * name; a part with no DTO still has every token and placeholder in its strings replaced.
 */

/** The DTOs of the parts of a draft, by the names the draft carries. */
export interface SurrogateShapes {
  /** The input of each start, by the start's name. */
  readonly starts?: Readonly<Record<string, DtoClass>>;
  /** The output of each finish, by the finish's name. */
  readonly finishes?: Readonly<Record<string, DtoClass>>;
  readonly tenant?: DtoClass | undefined;
  readonly execution?: DtoClass | undefined;
  /** The input DTO of each tool, by the tool's name. */
  readonly tools?: Readonly<Record<string, DtoClass>>;
  /** The decision DTO of each pause target, by the target's name. */
  readonly decisions?: Readonly<Record<string, DtoClass>>;
}

/** A draft through the surrogates, and the kinds that were synthesized for the case's provenance. */
export interface Surrogated<T> {
  readonly draft: T;
  /** `provenance.synthesizedPiiKinds`: sorted, empty when nothing was masked. */
  readonly synthesizedPiiKinds: readonly string[];
}

const dtoOf = (
  table: Readonly<Record<string, DtoClass>> | undefined,
  name: string,
): DtoClass | undefined =>
  table === undefined ? undefined : Object.hasOwn(table, name) ? table[name] : undefined;

/** A case draft with its masked values replaced; a record, never the draft itself, is changed. */
export function surrogatedCaseDraft(
  draft: EvalCaseDraft,
  surrogates: Surrogates,
  shapes: SurrogateShapes = {},
): Surrogated<EvalCaseDraft> {
  const start = dtoOf(shapes.starts, draft.start);
  const replaced: EvalCaseDraft = {
    ...draft,
    ...(draft.tenant === undefined
      ? {}
      : {
          tenant: surrogates.value(draft.tenant, shapes.tenant) as Readonly<
            Record<string, unknown>
          >,
        }),
    ...(draft.execution === undefined
      ? {}
      : {
          execution: surrogates.value(draft.execution, shapes.execution) as Readonly<
            Record<string, unknown>
          >,
        }),
    history: draft.history.map((turn) => ({
      ...turn,
      input: surrogates.value(turn.input, dtoOf(shapes.starts, turn.start)),
      output: surrogates.value(turn.output, dtoOf(shapes.finishes, turn.finish)),
    })),
    turns: draft.turns.map((turn) => ({
      ...turn,
      input: surrogates.value(turn.input, start),
      ...(turn.pauses === undefined
        ? {}
        : {
            pauses: turn.pauses.map((pause) => ({
              ...pause,
              decision: surrogates.value(pause.decision, dtoOf(shapes.decisions, pause.target)),
            })),
          }),
    })),
    required: draft.required.map((call) => ({
      ...call,
      input: surrogates.value(call.input, dtoOf(shapes.tools, call.tool)),
    })),
  };
  return { draft: replaced, synthesizedPiiKinds: surrogates.synthesizedPiiKinds() };
}

/** A seed draft (#870) with its masked values replaced: the input by the node's input DTO, the tool calls by the tools'. */
export function surrogatedSeedDraft(
  draft: EvalDraft,
  surrogates: Surrogates,
  shapes: {
    readonly input?: DtoClass;
    readonly answer?: DtoClass;
    readonly tools?: SurrogateShapes["tools"];
  } = {},
): Surrogated<EvalDraft> {
  const observed = draft.observed;
  const replaced: EvalDraft = {
    ...draft,
    ...(draft.input === undefined ? {} : { input: surrogates.value(draft.input, shapes.input) }),
    ...(observed === undefined
      ? {}
      : {
          observed: {
            ...observed,
            ...(observed.answer === undefined
              ? {}
              : { answer: surrogates.value(observed.answer, shapes.answer) }),
            ...(observed.toolCalls === undefined
              ? {}
              : {
                  toolCalls: observed.toolCalls.map((call) => ({
                    ...call,
                    input: surrogates.value(call.input, dtoOf(shapes.tools, call.tool)),
                  })),
                }),
          },
        }),
  };
  return { draft: replaced, synthesizedPiiKinds: surrogates.synthesizedPiiKinds() };
}
