import { EffectErasedError } from "../core/erasure-errors.js";
import type { EffectKey } from "./effect-key.js";
import {
  assertBusinessKeyed,
  EffectUndoState,
  Reliance,
  relianceOn,
  reliantOf,
  UndoMark,
  undoMarkOn,
  type EffectReliance,
  type EffectUndoFacts,
  type FoundForUndo,
  type RelianceRequest,
  type UndoMarkAnswer,
  type UndoMarkRequest,
} from "./effect-undo.js";
import type { FoundUndoState } from "./effect-undo-read.js";
import { previousIdentityOf, storedOriginOf } from "./fenced-effect-key.js";
import { replayWriterOf } from "./fenced-effect-writer.js";
import { IdempotencyRunStatus, type IdempotencyRunOutcome } from "./fenced-effect.repository.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import type { FencedEffectResultRow } from "./in-memory-fenced-effect-rows.js";
import { assertCallNotErased, callRowOf } from "./in-memory-outbound-call-rows.js";
import type { OutboundCallRecord, OutboundCallReliance } from "./outbound-call-record.js";
import { OutboundCallStatus } from "./outbound-call-status.js";
import { stepIdentityOf } from "./step-rows.js";

/**
 * The undo mark and the note of who relies on an effect (#1621), of the two in-memory stores: run inside their fenced step,
 * nothing in between.
 */

/** The result stored under the key — or, after a rotation of the idempotency secret, under its previous digest. */
export function storedEffectOf(
  database: InMemoryDatabase,
  key: EffectKey,
): readonly [string, FencedEffectResultRow] | undefined {
  for (const at of [key, previousIdentityOf(key)]) {
    if (at === undefined) continue;
    const row = stepIdentityOf(at);
    const stored = database.fencedEffectResults.get(row);
    if (stored !== undefined) return [row, stored];
  }
  return undefined;
}

/** A row the rules are asked about, and how its two facts are written. */
interface Found extends FoundForUndo {
  readonly isCleared: boolean;
  readonly write: (facts: EffectUndoFacts) => void;
}

function markedOn(
  key: EffectKey,
  request: UndoMarkRequest,
  found: Found | undefined,
): UndoMarkAnswer {
  if (found === undefined) return { mark: UndoMark.Missing };
  const { answer, facts } = undoMarkOn(key, request, found);
  if (facts !== undefined) found.write(facts);
  return structuredClone(answer);
}

/** Whether the key's execution may rely on the row; the note is written. */
function isReliedOn(key: EffectKey, request: RelianceRequest, found: Found): boolean {
  const { isGiven, reliedBy } = relianceOn(reliantOf(key), found, request);
  if (reliedBy !== undefined) found.write({ reliedBy: structuredClone(reliedBy) });
  return isGiven;
}

/** The key's intent and how to write it. */
function callOf(
  database: InMemoryDatabase,
  key: EffectKey,
): { readonly record: OutboundCallRecord; readonly found: Found } | undefined {
  assertBusinessKeyed(key);
  const row = callRowOf(database, key);
  assertCallNotErased(database, row);
  const record = database.outboundCalls.get(row);
  if (record === undefined) return undefined;
  return {
    record,
    found: {
      ...record,
      maker: record.attemptOwner,
      isPending: record.status === OutboundCallStatus.Pending,
      isCleared: record.request === "",
      write: (facts) => {
        database.outboundCalls.set(row, { ...record, ...facts });
      },
    },
  };
}

export const markedCall = (
  database: InMemoryDatabase,
  key: EffectKey,
  request: UndoMarkRequest,
): UndoMarkAnswer => markedOn(key, request, callOf(database, key)?.found);

/** `readAt`: the store's time, as every read by key gives it. */
export function reliedCall(
  database: InMemoryDatabase,
  key: EffectKey,
  request: RelianceRequest,
  readAt: string,
): OutboundCallReliance {
  const call = callOf(database, key);
  if (call === undefined) return { reliance: Reliance.Missing };
  const { isGiven, reliedBy } = relianceOn(reliantOf(key), call.found, request);
  if (!isGiven) return { reliance: Reliance.Undone };
  if (reliedBy !== undefined) call.found.write({ reliedBy: structuredClone(reliedBy) });
  const kept = reliedBy === undefined ? call.record : { ...call.record, reliedBy };
  return { reliance: Reliance.Relied, record: { ...structuredClone(kept), readAt } };
}

/** The key's stored result and how to write it. */
function effectOf(
  database: InMemoryDatabase,
  key: EffectKey,
): { readonly stored: FencedEffectResultRow; readonly found: Found } | undefined {
  assertBusinessKeyed(key);
  const at = storedEffectOf(database, key);
  if (at === undefined) return undefined;
  const [row, stored] = at;
  if (stored.result === null) throw new EffectErasedError();
  return {
    stored,
    found: {
      ...stored,
      maker: storedOriginOf(stored.origin)?.executionId,
      isCleared: stored.result === "",
      write: (facts) => {
        database.fencedEffectResults.set(row, { ...stored, ...facts });
      },
    },
  };
}

export const markedEffect = (
  database: InMemoryDatabase,
  key: EffectKey,
  request: UndoMarkRequest,
): UndoMarkAnswer => markedOn(key, request, effectOf(database, key)?.found);

export function reliedEffect(
  database: InMemoryDatabase,
  key: EffectKey,
  request: RelianceRequest,
): EffectReliance<IdempotencyRunOutcome<unknown>> {
  const effect = effectOf(database, key);
  if (effect === undefined) return { reliance: Reliance.Missing };
  const { stored, found } = effect;
  if (!isReliedOn(key, request, found)) return { reliance: Reliance.Undone };
  return {
    reliance: Reliance.Relied,
    record: {
      status: IdempotencyRunStatus.Replayed,
      result: JSON.parse(stored.result ?? "null") as unknown,
      token: stored.token,
      ...replayWriterOf(key, stored),
    },
  };
}

/** Read-only undo mark and reliers of `key` in memory (`effect-undo-read.ts`). */
export function inMemoryUndoStateOf(
  database: InMemoryDatabase,
  key: EffectKey,
): Promise<FoundUndoState | undefined> {
  const found = storedEffectOf(database, key)?.[1];
  if (found === undefined || found.result === null) return Promise.resolve(undefined);
  return Promise.resolve({
    undoState: found.result === "" ? EffectUndoState.Begun : found.undoState,
    makerId: storedOriginOf(found.origin)?.executionId,
    reliedBy: found.reliedBy,
  });
}
