import type { HoldMissingInputTask } from "../channels/hold-targets.js";
import type { AnswerPermissionContext, PauseAssignee } from "../channels/pause-contexts.js";
import type { Class } from "../components/injection.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import { hours, type Milliseconds } from "../units/index.js";

/**
 * What the framework does on its own about a tree it holds (#1552, ADR-0040): `@Application({ holdPolicy })` and
 * `@Workflow({ holdPolicy })`, per `HoldReason`. A held tree is never lost: the defaults lift a tree only onto a build
 * proven to continue it, tell an operator through a channel and the logs, and never cancel. A cancel on a timer (`ttl`)
 * is opt-in, refused for an unreadable checkpoint, for a reason this build does not know and for a workflow whose effects are
 * not all undone (`[hold-policy.ttl-on-unreadable]`, `[hold-policy.action-on-unrecognised]`, `[hold-policy.ttl-without-undo]`). Types only: the root import loads none of the
 * look that acts on it.
 */

/** Who is told about a held tree, and when it is told again (#1552). */
export interface HoldEscalationPolicy {
  /** `false`: nobody is told (the log and the metric still are). Default `true`. */
  readonly enabled?: boolean;
  /** The `@Channel` whose `target` is `HoldEscalationNotice`: where the notices go. Without one, the log alone tells. */
  readonly channel?: Class;
  /** Who the notices are for, as the channel's `assignees`. */
  readonly assignees?: readonly string[];
  /** How long after the first notice a tree still held is told again (`escalated`). Default `hours(4)`. */
  readonly escalateAfter?: Milliseconds;
  /** Where the second notice goes: another channel or other assignees; the first ones by default. */
  readonly escalateTo?: {
    readonly channel?: Class;
    readonly assignees?: readonly string[];
  };
}

/** When a held tree is lifted without an operator (#1552): only onto another build proven to continue it. */
export interface HoldAutoLiftPolicy {
  /** Whether a lift is tried at all. */
  readonly enabled: boolean;
  /** How long a tree stays held before a lift is tried. Default 0. */
  readonly minHoldAge?: Milliseconds;
  /** The most holds of one tree an automatic lift follows (its `holdEpoch`): a tree held again more often waits for an operator. Default 3. */
  readonly maxAttempts?: number;
}

/** What is done about the trees held for one reason (#1552). */
export interface HoldReasonPolicy {
  /** Lift onto a compatible build of another id: `true`, `false`, or the policy. */
  readonly autoLift?: boolean | HoldAutoLiftPolicy;
  /** Tell somebody: `true` (the inherited escalation), `false`, or the policy over the inherited one. */
  readonly escalation?: boolean | HoldEscalationPolicy;
  /**
   * Cancel a tree held this long, its undo run in full (opt-in, never a default). One whose undo cannot run
   * (`ExecutionError.HoldUndoBlocked`) stays held and is escalated at once.
   */
  readonly ttl?: Milliseconds;
}

/** The policy of a tree whose checkpoint no key opens: its undo cannot be read, so it is never cancelled on a timer. */
export interface UnreadableHoldPolicy extends Omit<HoldReasonPolicy, "ttl"> {
  readonly ttl?: never;
}

/** The policy of a tree with an effect of unknown outcome (#1843, #1850): it is told, never lifted onto a build nor cancelled on a timer. One held for calls alone goes on by itself once they are settled. */
export interface UnknownEffectHoldPolicy extends Omit<UnreadableHoldPolicy, "autoLift"> {
  readonly autoLift?: never;
}

/** The policy of a tree held for a reason this build does not know: nothing is done about it but telling somebody. */
export interface UnrecognisedHoldPolicy extends Pick<HoldReasonPolicy, "escalation"> {
  /** Not offered: what this build cannot name it cannot prove repaired. */
  readonly autoLift?: never;
  /** Not offered: whether its undo is safe is not known. */
  readonly ttl?: never;
}

/**
 * Asking a person to supply a missing required input (#1571): opt-in, off by default. When a node's required input has
 * no value, a durable pause of the built-in `HoldMissingInputTask` is opened before the step runs, instead of holding
 * the tree at once; an answer that fits the field's DTO is written into the path scope and the visit goes on. A pause
 * that expires unanswered holds the tree as without an ask.
 */
export interface AskMissingInputPolicy {
  /**
   * `false`: nobody is asked, the tree is held at once. A level that names a `channel` turns the ask on at that level
   * unless that same level says `enabled: false` — then off wins (`[ask.channel-ignored]` warns).
   */
  readonly enabled?: boolean;
  /** The listed `@Channel({ target: HoldMissingInputTask })` the ask goes through. Required when `enabled` is `true`. */
  readonly channel?: Class;
  /**
   * Who may answer the ask, as the channel names a person (`actor.id`: a Slack member id, a Telegram user id): anyone
   * else is refused with `PauseError.PermissionDenied`; `{ group }`: whoever the channel verified as its member. Left out:
   * whoever the channel lets answer; an empty list is an error.
   */
  readonly assignees?: readonly PauseAssignee[];
  /**
   * Who may answer, decided by code — a pause target's `permitAnswer`, for the ask: only `true` lets the answer through. Named,
   * it alone decides, so `assignees` may be a team or a directory id it looks the person up in.
   */
  readonly permitAnswer?: (
    ctx: AnswerPermissionContext<typeof HoldMissingInputTask>,
  ) => boolean | Promise<boolean>;
  /**
   * The `@ChannelInterpreter` that reads a free-text reply no one can read as it is. A reply that is the JSON object of
   * the missing fields, or the plain value of a single one, never needs it.
   */
  readonly channelInterpreter?: Class;
  /** How long the ask waits before the tree is held. Default `hours(24)`. */
  readonly timeout?: Milliseconds;
}

/** What is done about a tree held because a required input has no value (#1552) and whether a person is asked first (#1571). */
export interface RequiredInputMissingHoldPolicy extends HoldReasonPolicy {
  /** Ask a person for the value (`true`: with the inherited channel), or not (`false`), or how. */
  readonly ask?: boolean | AskMissingInputPolicy;
}

/**
 * `@Application({ holdPolicy })` / `@Workflow({ holdPolicy })` (#1552): the escalation every reason inherits, and a
 * policy per reason. A workflow's wins over its application's, field by field; the application's over the defaults.
 */
export interface HoldPolicy {
  /** The escalation of every reason that sets none of its own. */
  readonly escalation?: HoldEscalationPolicy;
  /** A restored value no longer fits its DTO: lifted by default onto a build whose DTOs read it. */
  readonly [HoldReason.RestoredValueInvalid]?: HoldReasonPolicy;
  /** No live build can continue it: lifted by default onto one that can. */
  readonly [HoldReason.NoCompatibleBuild]?: HoldReasonPolicy;
  /** No key opens its checkpoint: escalated by default, never cancelled on a timer. */
  readonly [HoldReason.CheckpointUnreadable]?: UnreadableHoldPolicy;
  /** A required input has no value: escalated by default; a person may be asked for it first (`ask`). */
  readonly [HoldReason.RequiredInputMissing]?: RequiredInputMissingHoldPolicy;
  /** A provider served another model snapshot: lifted by default onto an attested or overridden build. */
  readonly [HoldReason.ModelSnapshotMismatch]?: HoldReasonPolicy;
  /** No instance runs the build or the profile an experiment pinned it to: lifted by default by one that does. */
  readonly [HoldReason.VariantUnavailable]?: HoldReasonPolicy;
  /** Whether an action took effect is not known: escalated by default, never lifted or cancelled by the policy. */
  readonly [HoldReason.EffectOutcomeUnknown]?: UnknownEffectHoldPolicy;
  /** A recorded answer reached no step: escalated by default; a lift tries the answer once more. */
  readonly [HoldReason.AnswerNotTaken]?: HoldReasonPolicy;
  /** Its process died again and again at one step: escalated by default, never lifted on its own. */
  readonly [HoldReason.TakeoverLimit]?: HoldReasonPolicy;
  /** Its process died ten times as often, mostly during outages of a store: escalated by default, never lifted on its own. */
  readonly [HoldReason.TakeoverCeiling]?: HoldReasonPolicy;
  /** A newer build held it for a reason this one does not know: escalated by default, never lifted or cancelled on its own. */
  readonly [HoldReason.Unrecognised]?: UnrecognisedHoldPolicy;
}

/** How long after the first notice a tree still held is told again. */
export const DEFAULT_ESCALATE_AFTER: Milliseconds = hours(4);
/** The most holds of one tree an automatic lift follows. */
export const DEFAULT_MAX_AUTO_LIFT_ATTEMPTS = 3;

/** One reason's policy with every default filled in: what the look acts on. */
export interface ResolvedHoldPolicy {
  readonly autoLift: {
    readonly enabled: boolean;
    readonly minHoldAge: Milliseconds;
    readonly maxAttempts: number;
  };
  readonly escalation: {
    readonly enabled: boolean;
    readonly channel?: Class | undefined;
    readonly assignees: readonly string[];
    readonly escalateAfter: Milliseconds;
    readonly escalateTo: {
      readonly channel?: Class | undefined;
      readonly assignees: readonly string[];
    };
  };
  readonly ttl?: Milliseconds | undefined;
}

/** The reasons an automatic lift is on for by default: a build that fits can be proven. */
const LIFTED_BY_DEFAULT: ReadonlySet<HoldReason> = new Set([
  HoldReason.RestoredValueInvalid,
  HoldReason.NoCompatibleBuild,
  HoldReason.ModelSnapshotMismatch,
  HoldReason.VariantUnavailable,
]);

/** The reasons no timer cancels: the undo cannot be read or cannot know what it would leave (#1850), or the cause is not known. */
const NEVER_TIMED: ReadonlySet<HoldReason> = new Set([
  HoldReason.CheckpointUnreadable,
  HoldReason.EffectOutcomeUnknown,
  HoldReason.Unrecognised,
]);
/**
 * The reasons no timer lifts, whatever a JavaScript caller wrote: a lift of an unknown effect says that a person looked (#1850),
 * and what this build cannot name it cannot prove repaired (`[hold-policy.action-on-unrecognised]` at assembly).
 */
const NEVER_LIFTED: ReadonlySet<HoldReason> = new Set([
  HoldReason.EffectOutcomeUnknown,
  HoldReason.Unrecognised,
]);

/** One level's policy of a reason as an object: `true` / `false` / absent read as `enabled` alone. */
export function levelOf<T extends { readonly enabled?: boolean }>(
  value: boolean | T | undefined,
): Partial<T> | undefined {
  return typeof value === "boolean" ? ({ enabled: value } as Partial<T>) : value;
}

/** The levels of one reason, least specific first: the application's, then the workflow's; each its escalation, then the reason's. */
function levelsOf(policies: readonly (HoldPolicy | undefined)[], reason: HoldReason) {
  return policies.flatMap((policy) => {
    const own: HoldReasonPolicy | undefined = policy?.[reason];
    return [{ escalation: policy?.escalation }, own ?? {}];
  });
}

/** The fields the levels set, the most specific winning. */
export function merged<T extends object>(levels: readonly (Partial<T> | undefined)[]): Partial<T> {
  return levels.reduce<Partial<T>>((into, level) => {
    if (level === undefined) return into;
    const set = Object.entries(level).filter(([, value]) => value !== undefined);
    return { ...into, ...(Object.fromEntries(set) as Partial<T>) };
  }, {});
}

/** The lift of a reason with its defaults filled in. */
const autoLiftOf = (
  lift: Partial<HoldAutoLiftPolicy>,
  reason: HoldReason,
): ResolvedHoldPolicy["autoLift"] => ({
  // whatever a JavaScript caller wrote (`[hold-policy.action-on-unrecognised]` at assembly)
  enabled: !NEVER_LIFTED.has(reason) && (lift.enabled ?? LIFTED_BY_DEFAULT.has(reason)),
  minHoldAge: lift.minHoldAge ?? (0 as Milliseconds),
  maxAttempts: lift.maxAttempts ?? DEFAULT_MAX_AUTO_LIFT_ATTEMPTS,
});

/** The escalation of a reason with its defaults filled in: the second notice goes where the first did unless told otherwise. */
function escalationOf(told: Partial<HoldEscalationPolicy>): ResolvedHoldPolicy["escalation"] {
  const assignees = told.assignees ?? [];
  return {
    enabled: told.enabled ?? true,
    channel: told.channel,
    assignees,
    escalateAfter: told.escalateAfter ?? DEFAULT_ESCALATE_AFTER,
    escalateTo: {
      channel: told.escalateTo?.channel ?? told.channel,
      assignees: told.escalateTo?.assignees ?? assignees,
    },
  };
}

/**
 * One reason's policy for a tree whose root is a workflow of the application: the defaults, under the application's
 * `holdPolicy`, under the workflow's — field by field, the most specific level that sets one winning.
 */
export function resolvedHoldPolicy(
  reason: HoldReason,
  application: HoldPolicy | undefined,
  workflow: HoldPolicy | undefined,
): ResolvedHoldPolicy {
  const levels = levelsOf([application, workflow], reason);
  const lift = merged<HoldAutoLiftPolicy>(
    levels.map((level) => levelOf("autoLift" in level ? level.autoLift : undefined)),
  );
  const told = merged<HoldEscalationPolicy>(
    levels.map((level) => levelOf<HoldEscalationPolicy>(level.escalation)),
  );
  const { ttl } = merged<HoldReasonPolicy>(
    levels.map((level) => ("ttl" in level ? { ttl: level.ttl } : undefined)),
  );
  return {
    autoLift: autoLiftOf(lift, reason),
    escalation: escalationOf(told),
    // never on an unreadable checkpoint, whatever a JavaScript caller wrote (`[hold-policy.ttl-on-unreadable]` at assembly)
    ...(ttl === undefined || NEVER_TIMED.has(reason) ? {} : { ttl }),
  };
}

/** Who the history names for an automatic lift or cancel. */
export const HOLD_POLICY_ACTOR = "system:hold-policy";
