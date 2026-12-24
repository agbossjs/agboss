import { assignmentOf } from "../channels/pause-assignment.js";
import type { PauseTrailEntry, PauseAssignment } from "../channels/pause-contexts.js";
import { narrowedLimits } from "./pause-limits-stored.js";
import type { PauseReplacement } from "./pause-notices.js";
import { PauseResolution, PauseStatus, type PauseRecord } from "./pause-record.js";

/**
 * A reassigned pause and its replacement (#946): the records a reassignment makes and the step key a
 * replacement is stored under — the unique `(tenant, root, step key)` key of the tree holds.
 */

/** The suffix of a replacement's step key: `~r<n>` (#946). */
const REPLACEMENT_SUFFIX = /~r\d+$/u;

/** What a step key is read from: the key, and whether the pause is a replacement. */
export interface ReplacementKeyed {
  readonly stepKey: string;
  readonly reassignedFrom?: string | undefined;
}

/**
 * The step key a pause had before any reassignment: `run-1:s:1~r2` → `run-1:s:1` — only for a
 * **replacement** (`reassignedFrom` set). An ordinary pause's key is never cut: a tool call id the
 * model chose may end in `~r1`, and it would otherwise be read as another step's chain (#946).
 */
export const originalStepKeyOf = (pause: ReplacementKeyed): string =>
  pause.reassignedFrom === undefined
    ? pause.stepKey
    : pause.stepKey.replace(REPLACEMENT_SUFFIX, "");

/**
 * The step key of the next replacement of `pause`: its original key and `~r<n>`, `n` the lowest
 * number no pause of the tree has taken (a second reassignment is `~r2`, never `~r1~r1`, #946).
 */
export function replacementStepKeyOf(pause: ReplacementKeyed, taken: ReadonlySet<string>): string {
  const original = originalStepKeyOf(pause);
  let number = 1;
  while (taken.has(`${original}~r${String(number)}`)) number += 1;
  return `${original}~r${String(number)}`;
}

/** The pause moved to a replacement: `Cancelled`, `Reassigned`, pointing at it (#946). */
export const reassignedPause = (
  pause: PauseRecord,
  replacementId: string,
  at: Date,
): PauseRecord => ({
  ...pause,
  status: PauseStatus.Cancelled,
  resolution: PauseResolution.Reassigned,
  resolvedAt: at,
  reassignedTo: replacementId,
});

/** The entry a reassignment adds to the chain of custody: who moved the pause, when, to whom, why. */
function reassignedEntryOf(
  pause: PauseRecord,
  replacement: PauseReplacementInput,
  at: Date,
): PauseTrailEntry {
  const { actor, reason, due, timeout, to } = replacement;
  const deadline = due ?? timeout;
  const expiresAt = deadline === undefined ? pause.expiresAt : deadline.expiresAt;
  const target = to === undefined ? pause.target : to.target;
  const channel = to === undefined ? pause.channel : to.channel;
  return {
    action: "reassigned",
    at,
    ...(actor === undefined ? {} : { actor }),
    target,
    ...(channel === undefined ? {} : { channel }),
    ...assignmentOf(replacement),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** What a replacement is made from. */
export type PauseReplacementInput = Pick<
  PauseReplacement,
  | "pauseId"
  | keyof PauseAssignment
  | "actor"
  | "reason"
  | "due"
  | "timeout"
  | "to"
  | "countsAsExtension"
> & {
  readonly stepKey: string;
};

/** What a replacement never keeps of the old pause: its reference, its assignees and its channel (the replacement says its own). */
const ALWAYS_DROPPED: readonly string[] = [
  ...["externalRef", "assignees", "assigneeGroups", "assigneeOrgId", "channel"],
  // #1492: the replacement is unsent: it is polled only once its own send returned, never on the old pause's schedule
  ...["nextPollAt", "pollClaimedUntil", "pollClaimToken", "pollAttempts"],
  ...["pollConsecutiveFailures", "lastPolledAt", "refusedCandidateIds"],
];

/** What a replacement that sets a deadline does not keep either: the old deadline, its source and its reminder. */
const DEADLINE_KEYS: readonly string[] = ["expiresAt", "expiryBound", "remindAt"];

/**
 * The old pause without what a replacement does not keep: its reference, its assignees and its channel
 * (the replacement says its own), and when a new deadline is set its deadline and reminder.
 */
function keptOf(pause: PauseRecord, isNewDeadline: boolean): Omit<PauseRecord, "externalRef"> {
  const isDropped = (key: string): boolean =>
    ALWAYS_DROPPED.includes(key) || (isNewDeadline && DEADLINE_KEYS.includes(key));
  return Object.fromEntries(Object.entries(pause).filter(([key]) => !isDropped(key))) as Omit<
    PauseRecord,
    "externalRef"
  >;
}

/** Where a replacement waits: the destination's target and respondent, or the old pause's own; its channel, if any. */
function placeOf(pause: PauseRecord, to: PauseReplacement["to"]) {
  if (to === undefined) return pause.channel === undefined ? {} : { channel: pause.channel };
  return {
    target: to.target,
    respondent: to.respondent,
    ...(to.channel === undefined ? {} : { channel: to.channel }),
  };
}

/**
 * The pause that takes the place of `pause` for other addressees (#946): `Pending` and unsent, its
 * channel asked again; the deadline, its source, its reminder, the branches and the question are the
 * old pause's — a reassignment is no new deadline, unless an expiry made it (`due`, #1310a) or the
 * call set one (`timeout`). Its chain of custody is the old one's and a `reassigned` entry (and a
 * `timeout-changed` for a call that set a deadline); the channel's reference is not kept.
 */
export function replacementPause(
  pause: PauseRecord,
  replacement: PauseReplacementInput,
  at: Date,
): PauseRecord {
  const { pauseId, stepKey, due, timeout, to } = replacement;
  return {
    ...keptOf(pause, due !== undefined || timeout !== undefined),
    ...due,
    ...timeout,
    ...placeOf(pause, to),
    // only ever smaller: what the old pause carried, and what a destination target offers
    ...narrowedLimits(pause, to?.limits),
    pauseId,
    ...assignmentOf(replacement),
    stepKey,
    status: PauseStatus.Pending,
    isSent: false,
    askedAt: at,
    reassignedFrom: pause.pauseId,
    trail: [...pause.trail, ...entriesOf(pause, replacement, at)],
  };
}

/**
 * The entries a replacement adds to the chain of custody: its `reassigned`, and a `timeout-changed`
 * when the call set a deadline (`countsAsExtension`) — counted against `maxExtensions` in the same
 * write, as an in-place change's is, so a move to another target or channel is no way around it.
 */
function entriesOf(
  pause: PauseRecord,
  replacement: PauseReplacementInput,
  at: Date,
): readonly PauseTrailEntry[] {
  const entry = reassignedEntryOf(pause, replacement, at);
  return replacement.countsAsExtension === true
    ? [entry, { ...entry, action: "timeout-changed" }]
    : [entry];
}
