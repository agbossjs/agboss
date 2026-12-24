import { TOKEN_FORM } from "../mask-forms.js";
import { fieldLabelOf } from "../../dto/redact.js";
import { fieldsOf } from "../../dto/metadata.js";
import { isWalkable } from "../../dto/plain.js";
import type { DtoClass, FieldSpec } from "../../dto/types.js";
import { PiiActionKind } from "../actions.js";
import { PiiKind } from "../kinds.js";
import { fieldSurrogateOf, type FieldSurrogateGenerator } from "./fields.js";
import { keptPartOf, type KeptPart } from "./kept.js";
import { newTrace, replacedTokens, sequentialToken, streamOf, type Trace } from "./trace.js";

/**
 * The surrogate engine of one trace (#885): synthetic values for what the execution history kept
 * masked — keyed tokens (`<email:7f3a91c2d4e5b608>`), hashless placeholders (`<email>`), and the
 * `{ sensitive: PiiAction.* }` fields of DTOs — so a case drafted from it replays through the
 * DTOs' checks. A value's surrogate is `HMAC-SHA256(salt, "<tenantId>:<kind>:<maskedToken>")` and
 * nothing else: the same token is the same surrogate in every turn, tool call, pause, retrieved
 * chunk and trace, and no raw value goes in or comes out. A hashless placeholder carries no
 * identity: it gets the next surrogate of its kind in this trace.
 */

/** What one engine is made for. */
export interface SurrogateOptions {
  /** The project's salt (`surrogateSaltOf`). */
  readonly salt: string;
  readonly tenantId: string;
  /** The trace (the execution) this engine serves: hashless placeholders are numbered inside it. */
  readonly traceId?: string | undefined;
  /** Generators for fields no regular expression subset covers, by `Dto.field`. */
  readonly generators?: Readonly<Record<string, FieldSurrogateGenerator>> | undefined;
  /** Hashless placeholder labels beyond the PII kinds' (the sensitive fields' labels). */
  readonly labels?: readonly string[] | undefined;
}

/** The surrogates of one trace. */
export interface Surrogates {
  /** A text with its tokens and placeholders replaced by their surrogates. */
  readonly text: (text: string) => string;
  /**
   * A JSON value with every string through `text`; with its `dto`, every `sensitive` field (nested
   * DTOs and lists of them included) replaced by a value of the field's type and limits.
   */
  readonly value: (value: unknown, dto?: DtoClass) => unknown;
  /** The kinds a surrogate was made for so far (a PII kind's id, or a sensitive field's label), sorted: `provenance.synthesizedPiiKinds`. */
  readonly synthesizedPiiKinds: () => readonly string[];
}

const WHOLE_TOKEN = new RegExp(`^${TOKEN_FORM}$`, "u");

/** The kind a field stands for: its scalar kind's, else its label when that is a PII kind's id, else the label. */
function kindIdOfField(field: FieldSpec): string {
  if (field.kind === "email") return PiiKind.Email.id;
  if (field.kind === "phone-number") return PiiKind.Phone.id;
  const label = fieldLabelOf(field.name);
  return PiiKind.fromId(label)?.id ?? label;
}

/** The masked token a field's value stands for: keyed, a partial mask's own text, or the next anonymous one. */
function tokenOfField(trace: Trace, field: FieldSpec, kindId: string, value: unknown): string {
  const action = field.settings.sensitive;
  if (typeof value === "string" && action !== undefined) {
    const hash = action.kind === PiiActionKind.Tokenize ? WHOLE_TOKEN.exec(value)?.[2] : undefined;
    if (hash !== undefined) return `<${kindId}:${hash}>`;
    if (action.kind === PiiActionKind.MaskPart && value.includes("•••")) return value;
  }
  return sequentialToken(trace, kindId);
}

/** What a `keepFirst` / `keepLast` / `keepDomain` mask showed; nothing for a pattern mask or a value that is no mask. */
function keptOf(field: FieldSpec, value: unknown): KeptPart | undefined {
  const action = field.settings.sensitive;
  if (action?.kind !== PiiActionKind.MaskPart || typeof value !== "string") return undefined;
  return action.part.pattern === undefined ? keptPartOf(value) : undefined;
}

/** The surrogate of one sensitive field of `dto`. */
function fieldValue(trace: Trace, dto: DtoClass, field: FieldSpec, value: unknown): unknown {
  const kindId = kindIdOfField(field);
  trace.synthesized.add(kindId);
  return fieldSurrogateOf({
    dto: dto.name,
    field,
    kindId,
    stream: streamOf(trace, kindId, tokenOfField(trace, field, kindId, value)),
    kept: keptOf(field, value),
    custom: trace.options.generators?.[`${dto.name}.${field.name}`],
  });
}

const isMasked = (field: FieldSpec | undefined, item: unknown): field is FieldSpec =>
  field?.settings.sensitive !== undefined && item !== undefined && item !== null;

function walk(trace: Trace, value: unknown, dto: DtoClass | undefined): unknown {
  if (typeof value === "string") return replacedTokens(trace, value);
  if (Array.isArray(value)) return value.map((item: unknown) => walk(trace, item, dto));
  if (!isWalkable(value)) return value;
  const fields = new Map(
    (dto === undefined ? [] : fieldsOf(dto)).map((field) => [field.name, field]),
  );
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const field = fields.get(key);
      if (dto !== undefined && isMasked(field, item))
        return [key, fieldValue(trace, dto, field, item)];
      return [
        key,
        walk(trace, item, field?.element?.kind === "dto" ? field.element.dto : undefined),
      ];
    }),
  );
}

/** The engine of one trace. */
export function createSurrogates(options: SurrogateOptions): Surrogates {
  const trace = newTrace(options);
  return {
    text: (text) => replacedTokens(trace, text),
    value: (value, dto) => walk(trace, value, dto),
    synthesizedPiiKinds: () => [...trace.synthesized].sort(),
  };
}
