/**
 * The framework's hold on an execution tree (#1458, ADR-0040): a tree the framework froze because it
 * could not continue it safely — its checkpoint cannot be unsealed (#1401), a node's required input has
 * no value, a value restored under another configuration no longer fits its DTO. It is its own slot on
 * the tree's fence row, beside an operator's `app.pause`: both freeze the tree, either is lifted by its
 * own call, and a bad deployment never overwrites an operator's manual pause. Reasons and ids only,
 * never a value.
 */

/** Why the framework held a tree: a stable code, counted and logged. */
export enum HoldReason {
  /** A checkpoint value no key opens (`CheckpointUnsealError`, #1401): restore `previousPiiSecret`, then lift. */
  CheckpointUnreadable = "checkpoint-unreadable",
  /** A node about to run has a required input field without a value: the step did not run. */
  RequiredInputMissing = "required-input-missing",
  /** A value restored from a checkpoint written under another configuration fails its DTO. */
  RestoredValueInvalid = "restored-value-invalid",
  /** No build alive can continue the execution (#1465, ADR-0043): deploy one that can, or `agboss snapshots activate` a rolled-back build, then lift. */
  NoCompatibleBuild = "no-compatible-build",
  /** A provider served another model snapshot than the one the attested manifest sealed (#1461): `app.liftHold` never bypasses it. */
  ModelSnapshotMismatch = "model-snapshot-mismatch",
  /** The build or the profile an experiment pinned the execution to is run by no instance (#1665): bring it back, then lift. */
  VariantUnavailable = "variant-unavailable",
  /**
   * A step with an effect outside the application was under way when its instance was lost, and nothing says whether it took
   * effect (#1850): the actions are named (`unknownEffects`), and a person looks where the effect would be. Lifting says "I
   * looked": the framework neither runs nor undoes such an action after it. What the tree does then is what it was doing —
   * one with a durable cancel ends cancelled, any other goes on. No hold policy lifts it, and none cancels it unless the
   * application says so for this reason.
   */
  EffectOutcomeUnknown = "effect-outcome-unknown",
  /** A recorded answer reached none of the steps that wait, and the pass moved nothing else (#333): the answer is kept, a lift tries it once more. */
  AnswerNotTaken = "answer-not-taken",
  /** Its process died or hung `recovery.maxTakeovers` times without a finished step in between (#1878): find out why and whether the step took effect, then lift. */
  TakeoverLimit = "takeover-limit",
  /** Its process died or hung ten times that number at one step, most of them while a store could not be reached (#1878): look at the stores and at the step, then lift. */
  TakeoverCeiling = "takeover-ceiling",
  /** A newer build raised it for a reason this build does not know (#1851): held like the others, `recordedReason` has the word. Never raised itself. */
  Unrecognised = "unrecognised",
}

/** A hold's reason as a build reads it. */
export interface ReadHoldReason {
  readonly reason: HoldReason;
  /** The word the store has, when this build does not know it (`HoldReason.Unrecognised`). */
  readonly recordedReason?: string | undefined;
}

/** Reads the word a store has for a hold's reason: one this build does not know is a hold too, never none (#1851). */
export function holdReasonOfWord(word: string): ReadHoldReason {
  const reason = new Map<string, HoldReason>(
    Object.values(HoldReason).map((one) => [one, one]),
  ).get(word);
  return reason === undefined
    ? { reason: HoldReason.Unrecognised, recordedReason: word }
    : { reason };
}

/** The words this build knows: a listing by `HoldReason.Unrecognised` is of every other one. */
export const KNOWN_HOLD_WORDS: readonly string[] = Object.values(HoldReason).filter(
  (one) => one !== HoldReason.Unrecognised,
);

/** What raising a hold records, besides the clock: why, and the build that held it. */
export interface FrameworkHoldRequest {
  readonly reason: HoldReason;
  /** The build that held it (its `manifestHash` when the build is attested, else the workflow's `configHash`). */
  readonly heldByBuildId?: string | undefined;
}

/** A tree's hold as its fence row carries it. */
export interface FrameworkHold extends ReadHoldReason {
  readonly heldByBuildId?: string | undefined;
  /** When it was raised (the `Clock`'s ms). */
  readonly heldAt: number;
  /** When a lift began (ms): `null` until `app.liftHold` latches it; a retry reuses it. */
  readonly liftAt: number | null;
  /** Incremented each time a hold is raised on the tree; never lowered, never reset. */
  readonly holdEpoch: number;
}

/** One held tree of a listing. */
export interface HeldTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly hold: FrameworkHold;
  /** When the hold policy has something to do with it next (ms, `planHoldAction`, #786); `null`: never, an operator lifts it. */
  readonly nextActionAt?: number | null | undefined;
}

/** When a hold's policy acts next, for the hold of one epoch. */
export interface HoldActionPlan {
  readonly holdEpoch: number;
  /** The instant (ms); `null`: nothing is left for a timer to do. */
  readonly at: number | null;
}

/** What a listing of held trees filters by, and how much it returns. */
export interface HeldTreeQuery {
  readonly limit: number;
  /** The `next` of the previous page. */
  readonly after?: string | undefined;
  readonly tenantId?: string | undefined;
  readonly reason?: HoldReason | undefined;
  readonly heldByBuildId?: string | undefined;
}

/** A page of held trees, in the order of `(tenantId, rootExecutionId)`. */
export interface HeldTreePage {
  readonly items: readonly HeldTree[];
  /** Present when more follow: pass it as `after`. */
  readonly next?: string | undefined;
}

/** The cursor of a held tree: the keyset the listing is ordered by. */
export const heldCursorOf = (tree: Pick<HeldTree, "tenantId" | "rootExecutionId">): string =>
  JSON.stringify([tree.tenantId, tree.rootExecutionId]);

/** The tenant and root a cursor names; an unreadable cursor is none (the listing starts over). */
export function heldCursorParsed(
  cursor: string | undefined,
): { readonly tenantId: string; readonly rootExecutionId: string } | undefined {
  try {
    // Stryker disable next-line StringLiteral: no cursor and an unreadable one both throw in the parse and start over
    const parsed: unknown = JSON.parse(cursor ?? "");
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    )
      return { tenantId: parsed[0], rootExecutionId: parsed[1] };
  } catch {
    // an unreadable cursor starts the listing over
  }
  return undefined;
}
