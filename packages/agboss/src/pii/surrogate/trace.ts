import { PLACEHOLDER_FORM, TOKEN_FORM } from "../mask-forms.js";
import { PiiKind } from "../kinds.js";
import { KIND_SURROGATES } from "./kind-surrogates.js";
import type { SurrogateOptions } from "./engine.js";
import { surrogateStreamOf, type SurrogateStream } from "./stream.js";

/**
 * What one trace's surrogates share (#885): the kinds made so far, the numbering of hashless
 * placeholders, and how a masked token becomes a stream and a surrogate in free text.
 */
export interface Trace {
  readonly options: SurrogateOptions;
  readonly synthesized: Set<string>;
  readonly sequences: Map<string, number>;
}

/** `<email:7f3a91c2d4e5b608>`: a keyed token. */
const TOKEN = new RegExp(TOKEN_FORM, "gu");
/** `<email>`: a placeholder. */
const PLACEHOLDER = new RegExp(PLACEHOLDER_FORM, "gu");

export const newTrace = (options: SurrogateOptions): Trace => ({
  options,
  synthesized: new Set(),
  sequences: new Map(),
});

/** The stream of a masked token: `HMAC-SHA256(salt, "<tenantId>:<kind>:<maskedToken>")`. */
export const streamOf = (trace: Trace, kindId: string, token: string): SurrogateStream =>
  surrogateStreamOf(trace.options.salt, `${trace.options.tenantId}:${kindId}:${token}`);

/** The next anonymous token of a kind in this trace: a placeholder has no identity of its own. */
export function sequentialToken(trace: Trace, kindId: string): string {
  const next = (trace.sequences.get(kindId) ?? 0) + 1;
  trace.sequences.set(kindId, next);
  return `<${kindId}>#${trace.options.traceId ?? ""}#${String(next)}`;
}

/** The surrogate of a masked token in free text: the kind's own format, else a labelled value. */
function textSurrogate(trace: Trace, kindId: string, token: string): string {
  trace.synthesized.add(kindId);
  const stream = streamOf(trace, kindId, token);
  const own = KIND_SURROGATES[kindId];
  return own === undefined ? `${kindId}-${stream.hex(8)}` : own(stream);
}

/** A text with its keyed tokens and its placeholders of known labels replaced by their surrogates. */
export function replacedTokens(trace: Trace, text: string): string {
  const labels = new Set(trace.options.labels ?? []);
  return text
    .replace(TOKEN, (_all, label: string, hash: string) =>
      textSurrogate(trace, label, `<${label}:${hash}>`),
    )
    .replace(PLACEHOLDER, (all, label: string) =>
      PiiKind.fromId(label) !== undefined || labels.has(label)
        ? textSurrogate(trace, label, sequentialToken(trace, label))
        : all,
    );
}
