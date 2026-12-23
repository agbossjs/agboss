import type { ErrorRecord } from "../core/error-record.js";
import { fieldsOf } from "../dto/metadata.js";
import { maskedDtoValue } from "../dto/redact.js";
import { strictMatchOf } from "../dto/schema.js";
import { FileDto } from "../dto/standard/file.js";
import { summaryOf, type SummaryScope } from "../dto/summary-value.js";
import type { DtoClass, FieldSpec } from "../dto/types.js";
import { storedFieldMask, summaryScopeOf } from "./final-output-mask.js";
import {
  contractDtosOf,
  HIDDEN_CALL,
  mayQuoteContract,
  recordDtosOf,
  type CallSide,
} from "./record-dtos.js";
import type { PiiRuntime } from "./runtime.js";
import {
  HIDDEN_ERROR_TEXT,
  hiddenByName,
  holdsNamed,
  recordNamesOf,
  type KnownParts,
  type RecordNamesDeps,
} from "./sensitive-names.js";

/**
 * A call to an `@A2AAgent` as a record keeps it (#1763): in the history, an export, a child's ended record and what a
 * shadow replay reads. The project's code gives the call any object, so a value is masked as its contract's DTO only
 * when it is one, strictly; else — one field too many is enough — every field named like a `sensitive` one of the
 * workflow is hidden, wherever it stands, as an outbound call's are (`hiddenByName`).
 */

/** What a kept call holds of what it asked and got. */
interface KeptCall {
  readonly agent: string;
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: ErrorRecord;
}

/** The fields kept as their summary, by name, once per index of a workflow's DTOs. */
const summariesOfGraph = new WeakMap<object, ReadonlyMap<string, FieldSpec>>();

function summaryFieldsOf(dtos: ReadonlyMap<string, DtoClass>): ReadonlyMap<string, FieldSpec> {
  const known = summariesOfGraph.get(dtos);
  if (known !== undefined) return known;
  const fields = new Map<string, FieldSpec>();
  const seen = new Set<DtoClass>();
  const visit = (dto: DtoClass): void => {
    if (seen.has(dto)) return;
    seen.add(dto);
    for (const field of fieldsOf(dto)) {
      if (field.settings.observability === "summary") fields.set(field.name, field);
      if (field.element?.kind === "dto") visit(field.element.dto);
    }
  };
  for (const dto of dtos.values()) visit(dto);
  summariesOfGraph.set(dtos, fields);
  return fields;
}

/** An error's record with its text, its details and its causes' hidden: a peer's error often quotes the request. */
const hiddenErrorOf = ({ name, code, lineage, message, cause }: ErrorRecord): ErrorRecord => ({
  name,
  code,
  lineage,
  message: message === "" ? "" : HIDDEN_ERROR_TEXT,
  ...(cause === undefined ? {} : { cause: hiddenErrorOf(cause) }),
});

/** How the A2A calls of the runs of `deps`' workflow are kept, in the records of `tenantId`. */
export function maskedA2ACallOf(
  deps: RecordNamesDeps & { readonly pii?: PiiRuntime | undefined },
  tenantId: string,
): <C extends KeptCall>(call: C) => C {
  const mask = storedFieldMask(deps.pii);
  const names = recordNamesOf(deps);
  const summary: SummaryScope = summaryScopeOf(deps, tenantId);
  const summaries = summaryFieldsOf(recordDtosOf(deps.graph));
  const knownBy = (contract: readonly DtoClass[]): KnownParts => ({
    asKnown: (part) => {
      const dto = strictMatchOf(contract, part);
      return dto && { shown: maskedDtoValue(dto, part, mask, FileDto, summary) };
    },
    summaryOf: (name) => {
      const field = summaries.get(name);
      return field && ((shown) => summaryOf(field, shown, summary));
    },
  });
  const sideOf = (agent: string, side: CallSide, value: unknown): unknown => {
    const contract = contractDtosOf(deps.graph, agent, side);
    // an agent of no known contract: hidden whole (review-014 B2)
    return contract === undefined
      ? HIDDEN_CALL
      : hiddenByName(names, value, mask, knownBy(contract));
  };
  return (call) => ({
    ...call,
    input: sideOf(call.agent, "input", call.input),
    ...("output" in call ? { output: sideOf(call.agent, "output", call.output) } : {}),
    ...(call.error !== undefined &&
    (mayQuoteContract(deps.graph, call.agent) || holdsNamed(names, call.input))
      ? { error: hiddenErrorOf(call.error) }
      : {}),
  });
}
