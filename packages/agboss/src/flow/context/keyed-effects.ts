import type { EffectKey } from "../../infrastructure/effect-key.js";
import type { VisitOfStep } from "../../infrastructure/effect-undo.js";
import type { EffectOfOtherStep } from "../runtime/compensation/foreign-effects.js";

/**
 * An effect under a business key, as the entry of its step keeps it (#1621): what finds its record again when the step is undone,
 * for the record says who else was given the effect meanwhile. Only digests of the key: never its text.
 */

/** Which of `Idempotency`'s stores keeps the effect's record. */
export enum KeyedEffectKind {
  /** `sendOnce`: an outbound call. */
  Call = "call",
  /** `runOnce`: a fenced effect. */
  Write = "write",
}

export interface KeyedEffect {
  readonly kind: KeyedEffectKind;
  readonly name: string;
  /** The key's digest, as the store has it. */
  readonly businessKey: string;
  readonly previousBusinessKey?: string | undefined;
  readonly businessKeyHash?: string | undefined;
  /** Whose the record is, as `UndoMarkRequest.maker` names it; `undefined`: not known. */
  readonly maker?: string | undefined;
  /** The other visit of the same execution that made it; none: the step's own visit did, or nobody can say which. */
  readonly madeBy?: VisitOfStep | undefined;
  /**
   * Whose it is, when that visit was committed or undone in a child workflow that finished: its entry stayed there, while this one
   * moved up to the parent, which could not tell any more.
   */
  readonly keptBy?: EffectOfOtherStep | undefined;
  /** When its record may go (ISO 8601); `null`: never. */
  readonly expiresAt: string | null;
  /** The other system certainly refused it: nothing to undo, but the step tried under the key. */
  readonly isDeclined?: true | undefined;
}

/** The effect of `key`, made by `maker`; none for a step's own key: nobody else is ever given that effect. */
export function keyedEffectOf(
  key: EffectKey,
  kind: KeyedEffectKind,
  maker: string | undefined,
  madeBy?: VisitOfStep,
): KeyedEffect | undefined {
  const { name, businessKey, previousBusinessKey, businessKeyHash, expiresAt } = key;
  if (businessKey === undefined) return undefined;
  return {
    kind,
    name,
    businessKey,
    ...(previousBusinessKey === undefined ? {} : { previousBusinessKey }),
    ...(businessKeyHash === undefined ? {} : { businessKeyHash }),
    ...(maker === undefined ? {} : { maker }),
    ...(madeBy === undefined ? {} : { madeBy }),
    expiresAt: expiresAt?.toISOString() ?? null,
  };
}

const idOf = ({ kind, name, businessKey }: KeyedEffect): string =>
  JSON.stringify([kind, name, businessKey]);

/** Each key once, the last note of it: the made ones first, then the refused ones nothing was made under. */
export function distinctKeyed(effects: readonly KeyedEffect[]): readonly KeyedEffect[] {
  const last = (all: readonly KeyedEffect[]) => new Map(all.map((one) => [idOf(one), one]));
  const made = last(effects.filter(({ isDeclined }) => isDeclined !== true));
  const declined = last(effects.filter(({ isDeclined }) => isDeclined === true));
  return [...made.values(), ...[...declined.values()].filter((one) => !made.has(idOf(one)))];
}
