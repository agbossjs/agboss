import type { EffectUndoFacts } from "./effect-undo.js";
import type { StoredKeyFacts } from "./fenced-effect-key.js";

/** The rows of the in-memory fenced effects (#500), as `InMemoryDatabase` keeps them. */

/** A scope's high-water mark: the highest token written under it, when (the `Clock`'s ms), and until when. */
export interface FencedEffectMarkRow {
  readonly highestToken: number;
  readonly storedAt: number;
  /** The latest expiry of every key written under the scope (ms), `null` = never. */
  readonly expiresAt: number | null;
}

/** A stored fenced-effect result: its JSON, the token it was written under, when, and until when. */
export interface FencedEffectResultRow extends StoredKeyFacts, EffectUndoFacts {
  readonly scopeKey: string;
  readonly token: number;
  readonly storedAt: number;
  /** When it may be removed (ms), `null` = never. */
  readonly expiresAt: number | null;
  /** `null` once the row was erased (#1471): the key stays, the payload goes. */
  readonly result: string | null;
  /** Where an erasure finds the row (#1471). */
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly isErased?: true;
}
