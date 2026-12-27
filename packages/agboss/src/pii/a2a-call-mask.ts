import { errorCausesOf } from "../core/error-causes.js";
import { MAX_ERROR_CAUSES, type ErrorRecord } from "../core/error-record.js";
import { fieldsOf } from "../dto/metadata.js";
import { summaryOf, type SummaryScope } from "../dto/summary-value.js";
import type { DtoClass, FieldSpec } from "../dto/types.js";
import { storedFieldMask, summaryScopeOf } from "./final-output-mask.js";
import { contractDtosOf, HIDDEN_CALL, mayQuoteContract, recordDtosOf } from "./record-dtos.js";
import { hiddenOr, NOT_HIDDEN } from "./hidden-on-failure.js";
import type { PiiRuntime } from "./runtime.js";
import { nameKeyOf } from "./spoken-names.js";
import {
  HIDDEN_ERROR_TEXT,
  hiddenByName,
  holdsNamed,
  recordNamesOf,
  type SummaryOf,
  type RecordNamesDeps,
} from "./sensitive-names.js";

/**
 * A call to an `@A2AAgent` as a record keeps it (#1763): in the history, an export, a child's ended record and what a
 * shadow replay reads. The project's code gives the call any object and a peer answers any, so no contract is asked what
 * the value is: every field named like a `sensitive` one of the workflow is hidden, wherever it stands, as an outbound
 * call's are (`hiddenByName`).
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
      if (field.settings.observability === "summary") fields.set(nameKeyOf(field.name), field);
      if (field.element?.kind === "dto") visit(field.element.dto);
    }
  };
  for (const dto of dtos.values()) visit(dto);
  summariesOfGraph.set(dtos, fields);
  return fields;
}

/** An error's record with its text, its details and its causes' hidden: a peer's error often quotes the request. */
function hiddenErrorOf(error: ErrorRecord): ErrorRecord {
  const chain = [
    ...errorCausesOf(error, { anyObject: true, limit: MAX_ERROR_CAUSES + 1 }),
  ] as ErrorRecord[];
  let built: ErrorRecord | undefined;
  for (const current of [...chain].reverse()) {
    const { name, code, lineage, message } = current;
    built = {
      name,
      code,
      lineage,
      message: message === "" ? "" : HIDDEN_ERROR_TEXT,
      ...(built === undefined ? {} : { cause: built }),
    };
  }
  return built ?? error;
}

/** How the A2A calls of the runs of `deps`' workflow are kept, in the records of `tenantId`. */
export function maskedA2ACallOf(
  deps: RecordNamesDeps & { readonly pii?: PiiRuntime | undefined },
  tenantId: string,
): <C extends KeptCall>(call: C) => C {
  const mask = storedFieldMask(deps.pii);
  const names = recordNamesOf(deps);
  const summary: SummaryScope = summaryScopeOf(deps, tenantId);
  const summaries = summaryFieldsOf(recordDtosOf(deps.graph));
  const summarised: SummaryOf = (name) => {
    const field = summaries.get(name);
    return field && ((shown) => summaryOf(field, shown, summary));
  };
  const sideOf = (agent: string, value: unknown): unknown =>
    // an agent of no known contract: hidden whole
    // Stryker disable next-line StringLiteral: equivalent — `contractDtosOf` returns `undefined` iff no contract names `agent`, regardless of side
    contractDtosOf(deps.graph, agent, "input") === undefined
      ? HIDDEN_CALL
      : hiddenByName(names, value, mask, summarised);
  const shownOf = <C extends KeptCall>(call: C): C => ({
    ...call,
    input: sideOf(call.agent, call.input),
    ...("output" in call ? { output: sideOf(call.agent, call.output) } : {}),
    ...(call.error !== undefined &&
    (mayQuoteContract(deps.graph, call.agent) || holdsNamed(names, call.input))
      ? { error: hiddenErrorOf(call.error) }
      : {}),
  });
  return (call) =>
    hiddenOr(
      () => shownOf(call),
      () => ({
        ...call,
        input: NOT_HIDDEN,
        ...("output" in call ? { output: NOT_HIDDEN } : {}),
        ...(call.error === undefined ? {} : { error: hiddenErrorOf(call.error) }),
      }),
    );
}
