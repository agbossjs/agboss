import {
  UndoMark,
  undoerOf,
  type EffectReliance,
  type Reliance,
  type RelianceRequest,
  type UndoMarkAnswer,
  type UndoMarkRequest,
} from "../../infrastructure/effect-undo.js";
import type { ExecutionLease } from "../../infrastructure/execution-lease.repository.js";
import type { EffectKey } from "../../infrastructure/fenced-effect.repository.js";
import type { ContractCase } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import { businessKeyOf, type LeaseHoldingStores } from "./fenced-effect-data.js";

/** What the undo cases of both effect stores (#1621) share: how they reach a store, and the keys they ask with. */

/** An effect store under test, as these cases use it. */
export interface UndoMarkStore {
  markUndoBegun(key: EffectKey, request: UndoMarkRequest): Promise<UndoMarkAnswer>;
  relyOn(key: EffectKey, request: RelianceRequest): Promise<EffectReliance<unknown>>;
  deleteExpired(now: Date): Promise<number>;
}

/** How the cases reach one kind of effect. */
export interface UndoMarkKit<TStores extends LeaseHoldingStores> {
  /** The issue and the kind, before each case's name. */
  readonly title: string;
  storeOf(stores: TStores): UndoMarkStore;
  /** Records the effect of `key`, ended, kept until `expiresAt`. */
  record(stores: TStores, key: EffectKey, expiresAt: Date | null): Promise<void>;
  /** Who made what `record` recorded, as `UndoMarkRequest.maker` names it. */
  makerOf(key: EffectKey): string;
}

export const BY = undoerOf("execution-1:charge-action:1");
export const BY_ANOTHER = undoerOf("execution-1:charge-again-action:1");
export const MARKED = { mark: UndoMark.Marked };

/** The key of round `round`. */
export const roundOf = (key: EffectKey, round: number): EffectKey =>
  effectKeyForTesting(key, { businessKey: `order:${String(round)}` });

/** `key` as another execution of the tree under `lease` asks with it. */
export const asExecution = (lease: ExecutionLease, executionId: string): EffectKey =>
  effectKeyForTesting(businessKeyOf(lease), {
    origin: { executionId, nodeId: "charge-action", visitNumber: 1 },
  });

/** One case of any effect store. */
export type MakeCase = <TStores extends LeaseHoldingStores>(
  kit: UndoMarkKit<TStores>,
) => ContractCase<TStores>;

export const named = ({ title }: { readonly title: string }, text: string): string =>
  `#1621: ${title}: ${text}`;

export const markOf = <TStores extends LeaseHoldingStores>(
  kit: UndoMarkKit<TStores>,
  stores: TStores,
  key: EffectKey,
  more: Partial<UndoMarkRequest> = {},
): Promise<UndoMarkAnswer> =>
  kit.storeOf(stores).markUndoBegun(key, { maker: kit.makerOf(key), by: BY, ...more });

export const relianceOf = async <TStores extends LeaseHoldingStores>(
  kit: UndoMarkKit<TStores>,
  stores: TStores,
  key: EffectKey,
  request: RelianceRequest = {},
): Promise<Reliance> => (await kit.storeOf(stores).relyOn(key, request)).reliance;
