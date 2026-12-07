import { EffectErasedError } from "../../core/erasure-errors.js";
import { z } from "zod";
import { readStoredRow, parsedStoredJson } from "../../core/stored-json.js";
import { replayedFromOf, StoredKeyFactsSchema } from "../fenced-effect-key.js";
import {
  IdempotencyRunStatus,
  type EffectKey,
  type IdempotencyRunOutcome,
} from "../fenced-effect.repository.js";

const ResultRow = z.object({
  token: z.number(),
  result: z.string().nullable(),
  facts: z.string().nullable().default("{}"),
  erased: z.number().default(0),
});

/**
 * The outcome of a stored row of `key` (#500, #508): its result and token, and the step that wrote it
 * when another did. A row of the wrong type, a result or facts that are no JSON, or facts that are no
 * object are `StoreError.UnreadableRecord` (#1230).
 */
export function replayOfRow<TResult>(
  key: EffectKey,
  stored: unknown,
): IdempotencyRunOutcome<TResult> {
  const ids = { name: key.name };
  const { token, result, facts, erased } = readStoredRow({
    what: "fenced effect",
    row: stored,
    schema: ResultRow,
    ids: () => ids,
  });
  // an erased key (#1471) keeps its mark and no payload: refused before any comparison with its facts
  if (erased === 1 || result === null || facts === null) throw new EffectErasedError();
  // written by this store from the key's facts; an object, and its step is checked by replayedFromOf
  const replayedFrom = replayedFromOf(
    key,
    parsedStoredJson({
      what: "fenced effect facts",
      text: facts,
      ids,
      schema: StoredKeyFactsSchema,
    }),
  );
  return {
    status: IdempotencyRunStatus.Replayed,
    result: parsedStoredJson({ what: "fenced effect result", text: result, ids }) as TResult,
    token,
    ...(replayedFrom === undefined ? {} : { replayedFrom }),
  };
}
