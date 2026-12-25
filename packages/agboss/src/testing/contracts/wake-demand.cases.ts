import type { ModelDemand } from "./wake-demand-model.js";
import { RESTING_PAUSE, treeOf, type PausePlan, type TreePlan } from "./wake-demand-data.js";

/** One rule of the wake demand (#786): a tree, and what it needs of a worker — written out, not taken from the model. */
export interface WakeCase {
  readonly name: string;
  readonly tree: TreePlan;
  /** The sources that count it; none: nothing of the tree needs a worker. */
  readonly expected: Partial<ModelDemand>;
}

type Fields = Partial<Omit<TreePlan, "id">>;

const wakes = (name: string, expected: Partial<ModelDemand>, fields: Fields): WakeCase => ({
  name: `wakes: ${name}`,
  tree: treeOf("tree-1", fields),
  expected,
});
const rests = (name: string, fields: Fields): WakeCase => ({
  name: `rests: ${name}`,
  tree: treeOf("tree-1", fields),
  expected: {},
});
/** A tree resting at one pause. */
const at = (pause: Partial<PausePlan>, fields: Fields = {}): Fields => ({
  record: "paused",
  lease: "released",
  ...fields,
  pause: { ...RESTING_PAUSE, ...pause },
});

const UNLEASED = { unleasedRunningRoots: 1 } as const;
const ACTION = { duePauseActions: 1 } as const;
const MOVE = { unfinishedMoves: 1 } as const;
const HELD_RUNNING = { record: "running", lease: "released", isHeld: true } as const;
const PAUSED_RUNNING = { record: "running", lease: "released", isPaused: true } as const;

const ROOT_CASES: readonly WakeCase[] = [
  wakes("a root handed over", UNLEASED, { record: "running", lease: "released" }),
  wakes("a root whose holder died and whose lease ran out", UNLEASED, {
    record: "running",
    lease: "expired",
  }),
  wakes("a root answered and never taken", UNLEASED, { record: "running", lease: "none" }),
  rests("a root a live instance holds", { record: "running", lease: "held" }),
  rests("a root whose lease is retired: nobody gets it again", {
    record: "running",
    lease: "retired",
  }),
  rests("a held root", HELD_RUNNING),
  wakes(
    "a root its operator paused at work: a worker writes that it rests",
    UNLEASED,
    PAUSED_RUNNING,
  ),
  rests("a root its operator paused at work whose holder is alive", {
    ...PAUSED_RUNNING,
    lease: "held",
  }),
  rests("a held root its operator paused too", { ...HELD_RUNNING, isPaused: true }),
  rests("an erased root", { record: "running", lease: "released", isErased: true }),
  wakes("a held root whose cancel was requested", UNLEASED, {
    ...HELD_RUNNING,
    isCancelRequested: true,
  }),
  wakes("an externally paused root whose stop was requested", UNLEASED, {
    ...PAUSED_RUNNING,
    isStopRequested: true,
  }),
  rests("an ended root", { record: "answered", lease: "released" }),
];

const MOVE_CASES: readonly WakeCase[] = [
  wakes("a resting root whose cancel died", MOVE, at({}, { isCancelRequested: true })),
  wakes(
    "a held resting root whose cancel died",
    MOVE,
    at({}, { isCancelRequested: true, isHeld: true }),
  ),
  wakes("a resting root whose stop died", MOVE, at({}, { isStopRequested: true })),
  wakes("a resting root with no open pause whose cancel died", MOVE, {
    record: "paused",
    lease: "released",
    isCancelRequested: true,
  }),
  wakes("a root its operator paused, with no open pause, whose stop died", MOVE, {
    record: "paused",
    lease: "released",
    history: "externally-paused",
    isPaused: true,
    isStopRequested: true,
  }),
  wakes("a parked root an unpause died on", MOVE, {
    record: "paused",
    lease: "released",
    history: "externally-paused",
  }),
  wakes("a parked root a lift died on", MOVE, {
    record: "paused",
    lease: "released",
    history: "held",
  }),
  rests("a parked root still paused by its operator", {
    record: "paused",
    lease: "released",
    history: "externally-paused",
    isPaused: true,
  }),
  rests("a resting root with no pause and no operator's word: a restart lost its pauses", {
    record: "paused",
    lease: "released",
  }),
];

const PAUSE_CASES: readonly WakeCase[] = [
  rests(
    "a pause with a deadline, a reminder and a poll in the future",
    at({ expiry: "future", reminder: "future", poll: "future" }),
  ),
  wakes("a pause past its deadline", ACTION, at({ expiry: "due" })),
  wakes("a pause to remind of", ACTION, at({ reminder: "due" })),
  wakes("a pause to poll", ACTION, at({ poll: "due" })),
  wakes(
    "one pause with everything due counts once",
    ACTION,
    at({ expiry: "due", reminder: "due", poll: "due" }),
  ),
  rests("a pause another instance polls", at({ poll: "claimed" })),
  rests(
    "a held tree's deadline, reminder and poll: they wait for the lift",
    at({ expiry: "due", reminder: "due", poll: "due" }, { isHeld: true }),
  ),
  rests(
    "an externally paused tree's deadline and poll",
    at({ expiry: "due", poll: "due" }, { isPaused: true }),
  ),
  wakes(
    "an externally paused tree's reminder: it moves nothing of the tree",
    ACTION,
    at({ reminder: "due" }, { isPaused: true }),
  ),
  wakes("a replacement nobody sent", ACTION, at({ resend: "old" })),
  rests("a replacement its caller is sending", at({ resend: "fresh" })),
  rests("a replacement sent", at({ resend: "sent" })),
  rests("a pause never sent that replaces none: its step sends it", at({ resend: "none" })),
  wakes("an answer nobody took", ACTION, at({ status: "resolved" })),
  rests("an answer under an operator's pause", at({ status: "resolved" }, { isPaused: true })),
  rests("a pause taken", at({ status: "taken", expiry: "due" })),
  wakes("a pause left open by an ended root", ACTION, at({}, { record: "failed" })),
  rests("a pause of a root nobody recorded", at({ expiry: "due" }, { record: "none" })),
];

const HELD = { record: "paused", lease: "released", isHeld: true } as const;
const HOLD_CASES: readonly WakeCase[] = [
  wakes("a held tree nobody was told of", { dueHoldActions: 1 }, { ...HELD, holdAction: "due" }),
  rests("a held tree whose policy acts later", { ...HELD, holdAction: "later" }),
  rests("a held tree that waits for an operator", HELD),
  rests("an erased held tree", { ...HELD, holdAction: "due", isErased: true }),
  rests("a held tree nobody recorded", { ...HELD, record: "none", holdAction: "due" }),
];

const NOTICE_CASES: readonly WakeCase[] = [
  wakes("a notice to deliver", ACTION, at({ notice: "due" })),
  wakes("a notice to deliver of a held tree", ACTION, at({ notice: "due" }, { isHeld: true })),
  rests("a notice to try again later", at({ notice: "later" })),
  rests("a notice another instance delivers", at({ notice: "claimed" })),
  rests("a notice set aside", at({ notice: "dead" })),
  rests("a notice delivered", at({ notice: "delivered" })),
];

const QUEUE_CASES: readonly WakeCase[] = [
  wakes("a queued root", { queuedRoots: 1 }, { rootRow: "queued", record: "queued" }),
  wakes("a queued root its ingress never recorded", { queuedRoots: 1 }, { rootRow: "queued" }),
  wakes("a root pinned to a build", { queuedRoots: 1 }, { rootRow: "queued", build: "build-a" }),
  wakes("a root whose claimer died", { queuedRoots: 1 }, { rootRow: "stuck", record: "queued" }),
  rests("a queued root app.pause parked", { rootRow: "parked", record: "queued", isPaused: true }),
  rests("a queued shadow of an experiment", { rootRow: "queued", isShadow: true }),
  rests("a shadow whose claimer died", { rootRow: "stuck", isShadow: true }),
  rests("a root claimed a moment ago", { rootRow: "claimed", record: "queued" }),
  rests("a claimed root that rests", { rootRow: "stuck", record: "paused" }),
  wakes(
    "a queued child",
    { queuedChildren: 1 },
    { record: "running", lease: "held", childRow: "queued" },
  ),
  rests("a queued child of a held tree", {
    record: "running",
    lease: "held",
    isHeld: true,
    childRow: "queued",
  }),
  wakes(
    "a child whose worker died under a running root",
    { unleasedRunningChildren: 1 },
    { record: "running", lease: "held", childRow: "lost" },
  ),
  rests("a child a live instance runs", { record: "running", lease: "held", childRow: "held" }),
  rests(
    "a child whose worker died under a root that rests: its parent takes it back when it runs again",
    { record: "paused", childRow: "lost" },
  ),
];

export const WAKE_CASES: readonly WakeCase[] = [
  ...ROOT_CASES,
  ...MOVE_CASES,
  ...PAUSE_CASES,
  ...HOLD_CASES,
  ...NOTICE_CASES,
  ...QUEUE_CASES,
];
