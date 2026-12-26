import { isDeepStrictEqual } from "node:util";
import { ForkError } from "../core/error-families/fork-errors.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import { approvalsBefore } from "./fork-approvals.js";
import type { ForkContexts } from "./fork-contexts.js";
import { assertAcknowledged } from "./fork-effects.js";
import { assertSameGraph } from "./fork-graph.js";
import { hiddenPaths, isIndistinct } from "./fork-hidden.js";
import { assertNotUndone, assertSettled, type ForkLine } from "./fork-line.js";
import { guardsBefore } from "./fork-skipped.js";
import type { ForkMaskedState } from "./fork-surrogates.js";
import type { ForkEffect, ForkExecutionRequest, ForkRehydrated } from "./fork-types.js";
import { maskedTreeRecordOf, treeMasksFor } from "./record-masks.js";

/**
 * Whether a fork may run live (#1621). It goes on from steps it does not run again, so the record has to prove that each of them
 * still holds for it; what the record does not prove is refused, with where to fork from instead. No option lifts a refusal.
 */

/** What a live fork is checked on; `record` is as it is kept, its masked values not replaced. */
export interface LiveForkParts extends ForkLine {
  readonly request: ForkExecutionRequest;
  /** Whether it is the application's own checkpoint, its values as they are: nothing in it was masked. */
  readonly isRaw: boolean;
  /** The state rebuilt from that record. */
  readonly state: ForkRehydrated;
  readonly masked: ForkMaskedState;
  readonly contexts: ForkContexts;
  readonly effects: readonly ForkEffect[];
}

const withoutWeight = (tenant: Readonly<Record<string, unknown>>): object =>
  Object.fromEntries(Object.entries(tenant).filter(([field]) => field !== "weight"));

/** Each value of the contexts by its path, as JSON has it: a field that was left out is none. */
function valuesOf({ tenant, execution }: ExecutionHistoryRecord["contexts"]): Map<string, unknown> {
  const parts = JSON.parse(JSON.stringify({ tenant: withoutWeight(tenant), execution })) as object;
  return new Map(
    Object.entries(parts).flatMap(([part, fields]) =>
      Object.entries(fields as object).map(([field, value]) => [`${part}.${field}`, value]),
    ),
  );
}

/**
 * The context values that are not provably the source's: another value once both are masked, or one a mask made alike for two. The
 * steps the fork stands on read them, whatever they are: an account loaded for one caller is not another's.
 */
async function changedContextsOf({
  deps,
  record,
  isRaw,
  contexts,
}: LiveForkParts): Promise<readonly string[]> {
  const { executionId } = record;
  const kept = valuesOf(record.contexts);
  const differing = (given: ReadonlyMap<string, unknown>): readonly string[] =>
    [...new Set([...kept.keys(), ...given.keys()])].filter(
      (field) => !isDeepStrictEqual(given.get(field), kept.get(field)),
    );
  if (isRaw) return differing(valuesOf(contexts));
  const masks = treeMasksFor(deps, executionId, []);
  const shown = await maskedTreeRecordOf(
    { children: [], contexts },
    masks,
    executionId,
    "traceData",
  );
  const alike = [...kept].flatMap(([field, value]) => (isIndistinct(value) ? [field] : []));
  return [...new Set([...differing(valuesOf(shown.contexts)), ...alike])];
}

/** Every field a mask hid in what the fork goes on from: its state, and the steps and errors its record takes over. */
function maskedFieldsOf({ state, masked }: LiveForkParts): readonly string[] {
  const { startInput, scope, outdatedValues, stepRecords, lastError, handledErrors } = state;
  const left = [
    ...hiddenPaths("input", startInput),
    ...Object.entries(scope).flatMap(([slot, one]) => hiddenPaths(`scope.${slot}`, one.value)),
    ...outdatedValues.flatMap((one) => hiddenPaths(`outdated.${one.slot}`, one.value)),
    ...hiddenPaths("steps", stepRecords),
    ...hiddenPaths("lastError", lastError),
    ...hiddenPaths("handledErrors", handledErrors),
  ];
  return [...new Set([...masked.maskedFields, ...left])];
}

/** Throws when one of `found` is there. */
const refuseAny = (
  found: readonly string[],
  refusal: (found: readonly string[]) => ForkError,
): void => {
  if (found.length > 0) throw refusal(found);
};

/** One thing a live fork is refused for. */
interface LiveRule {
  readonly check: (parts: LiveForkParts) => void | Promise<void>;
  /** Whether it can change while the fork is prepared: asked again when the fork claims its id. */
  readonly isOpenEnded?: true;
}

/** Everything a live fork is refused for, in the order it is asked. A rule is changed or dropped here alone. */
const RULES: readonly LiveRule[] = [
  {
    check: ({ record, deps, index }) => {
      refuseAny(
        approvalsBefore(record, deps.graph, index),
        (approvals) => new ForkError.LiveAfterApproval({ approvals }),
      );
    },
  },
  {
    check: ({ record, deps, index }) => {
      refuseAny(
        guardsBefore(record, deps, index),
        (guards) => new ForkError.LiveAfterGuard({ guards }),
      );
    },
  },
  { check: assertNotUndone, isOpenEnded: true },
  { check: assertSettled, isOpenEnded: true },
  { check: ({ record, deps, state }) => assertSameGraph(record, deps, state) },
  {
    check: async (parts) => {
      refuseAny(
        await changedContextsOf(parts),
        (fields) => new ForkError.CallerChanged({ fields }),
      );
    },
  },
  {
    check: (parts) => {
      const fields =
        parts.isRaw || parts.request.allowSurrogateLiveEffects === true
          ? []
          : maskedFieldsOf(parts);
      refuseAny(fields, (found) => new ForkError.SurrogateLiveRefused({ fields: found }));
    },
  },
  {
    check: ({ effects, request }) => {
      assertAcknowledged(effects, request.acknowledgeNonIdempotentEffects);
    },
  },
];

/** Refuses a live fork the record does not prove safe, before anything runs. */
export async function assertLiveForkable(parts: LiveForkParts): Promise<void> {
  for (const { check } of RULES) await check(parts);
}

/** Asks what may have changed since once more, on the source as it was read and as the history has it now. */
export async function assertStillForkable(parts: LiveForkParts): Promise<void> {
  const { tenantId, executionId } = parts.record;
  const now = await parts.history.findByTenantIdAndExecutionId(tenantId, executionId);
  const records = now === undefined || now.payloadCompacted === true ? [] : [now];
  for (const record of [parts.record, ...records])
    for (const { check, isOpenEnded } of RULES)
      if (isOpenEnded === true) await check({ ...parts, record });
}
