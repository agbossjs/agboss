import { ExecutionError } from "../core/error-families/run-errors.js";
import {
  checkResume,
  type IncompatibleResumePolicy,
  type ResumeVersions,
  ResumeDecision,
} from "../run/resume-guard.js";
import { restingProblems } from "../resume/resume-relation.js";
import {
  ResumeProblemCode,
  type RestingPoint,
  type ResumeProblem,
} from "../resume/resume-problems.js";
import { seconds } from "../units/index.js";
import type { BuildRef } from "../turns/index.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { UNREGISTERED_BUILD, type OwnBuild } from "./own-build.js";

/**
 * Who may continue an execution (#1465, ADR-0043, #1453 decision 44): a build takes, answers or recovers an execution
 * only when (a) its build is proven compatible — the same build, the same snapshot, or the relation at the node the
 * execution rests at — and (b) its rank is not below that of the build that took the execution last, so an older build
 * in a rolling deployment never steals or downgrades what a newer one touched, though the two are schema-compatible.
 * One decision for `app.resume`, recovery and the expiry look; it throws `ExecutionError.IncompatibleResume`, which
 * leaves the execution as it is.
 */

/** The execution a decision is about. */
export interface GateRequest {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly threadId: string;
  /** What the record says it was written under (the 0.1.1 rule, used when no build is recorded). */
  readonly paused: ResumeVersions;
  readonly current: ResumeVersions;
  readonly policy: IncompatibleResumePolicy | undefined;
  /** The workflow of the tree's root: what it hands down to a child it rests inside of is part of the checkpoint. */
  readonly rootWorkflow: string;
  /** Where the execution rests; asked only when the builds' snapshots differ. */
  readonly point: () => Promise<RestingPoint | undefined>;
}

/** How long a repeat of the same "newer format" line is left out of the log. */
const NEWER_FORMAT_LOG_EVERY = seconds(60);

const refusal = (
  request: GateRequest,
  problems: readonly string[],
): ExecutionError.IncompatibleResume =>
  new ExecutionError.IncompatibleResume({
    threadId: request.threadId,
    executionId: request.rootExecutionId,
    paused: request.paused,
    current: request.current,
    problems,
  });

const line = (code: ResumeProblemCode, message: string): string => `[${code}] ${message}`;

const lineOf = (problem: ResumeProblem): string =>
  line(problem.code, `${problem.node}: ${problem.message}`);

/** One refusal's log line is throttled: a worker meeting a newer format meets it at every look. */
const lastNewerFormatLog = new WeakMap<OwnBuild, number>();

/** Whether the build's own rank, after a re-read from the store, is below the execution's. */
async function isBelow(own: OwnBuild, mine: BuildRef, rank: number): Promise<boolean> {
  return mine.buildSequence < rank && (await own.refreshedRank()) < rank;
}

/** The problems of the relation at the point, once per pair of snapshots and node. */
const verdicts = new WeakMap<OwnBuild, Map<string, readonly ResumeProblem[]>>();

function problemsAt(
  own: OwnBuild,
  oldHash: string,
  old: Parameters<typeof restingProblems>[0],
  point: RestingPoint,
  root: string,
): readonly ResumeProblem[] {
  const cache = verdicts.get(own) ?? new Map<string, readonly ResumeProblem[]>();
  verdicts.set(own, cache);
  const key = JSON.stringify([oldHash, point.workflow, point.node, root]);
  const known = cache.get(key);
  if (known !== undefined) return known;
  const found = restingProblems(old, own.snapshot, point, root);
  cache.set(key, found);
  return found;
}

/** The throttled warning of a snapshot written by a newer build: left to it, neither claimed nor held. */
function newerFormat(own: OwnBuild, request: GateRequest, format: number): void {
  own.sources.onNewerFormat?.();
  const now = own.clock.now().getTime();
  const last = lastNewerFormatLog.get(own) ?? Number.NEGATIVE_INFINITY;
  if (now - last < NEWER_FORMAT_LOG_EVERY) return;
  lastNewerFormatLog.set(own, now);
  own.log.warn(
    ResumeProblemCode.NewerSnapshotFormat,
    `execution ${request.rootExecutionId} rests under a snapshot of format ${String(format)}, newer than this build reads: it is left to a newer build`,
    { executionId: request.rootExecutionId, tenantId: request.tenantId },
  );
}

/** This build, and the build record of the execution, when there is something to compare; `undefined` otherwise. */
async function comparable(own: OwnBuild | undefined, request: GateRequest) {
  if (own?.ref === undefined) return undefined;
  const mine = own.ref;
  const row = await own.records.executionBuild(request.tenantId, request.rootExecutionId);
  // no build recorded, or one of another application's (a store shared by two): nothing to compare
  return row?.application === own.application ? { own, mine, row } : undefined;
}

async function stampUnderLease(
  own: OwnBuild,
  request: GateRequest,
  mine: { readonly buildSequence: number },
  lease: Pick<HeldExecutionLease, "assertHeld" | "token"> | undefined,
): Promise<void> {
  // and only a holder writes it: one that stalled since its take, past its lease, is no holder any more. Known here it
  // spares the write; the store proves the token in the write's own transaction (#1614)
  lease?.assertHeld();
  const stamped = await own.stamp(request.tenantId, request.rootExecutionId, lease);
  if (!stamped.isStamped) throw olderBuild(request, stamped.latest, mine.buildSequence);
}

/**
 * Decides whether this build may continue the execution; throws `ExecutionError.IncompatibleResume` when it may not.
 * Without a build of its own (a test's minimal deps) or without a recorded build for the execution, the 0.1.1 rule —
 * the same config hash, else the project's `onIncompatibleResume` — applies, which only ever refuses more.
 *
 * With the execution's `lease` this build is written on it as the one that took it last. Without one nothing is written (#1614): a
 * holder of another build may still move the execution, and an answer may still be refused.
 */
export async function decideResume(
  own: OwnBuild | undefined,
  request: GateRequest,
  options: {
    readonly stamps?: boolean;
    /** `false`: where the execution rests is not read now, and a decision that needs it is left to a later one (#1878). */
    readonly isPointKnown?: boolean;
    /** The lease the stamp is written under: trusted here, and proven by its token in the store's own transaction (#1614). */
    readonly lease?: Pick<HeldExecutionLease, "assertHeld" | "token"> | undefined;
  } = {},
): Promise<void> {
  // a build that never registered has no rank to compare: it continues nothing (fail closed), never the 0.1.1 rule
  if (own !== undefined && own.ref === undefined)
    throw refusal(request, [line(ResumeProblemCode.BuildUnregistered, UNREGISTERED_BUILD)]);
  const found = await comparable(own, request);
  if (found === undefined) {
    checkResume(legacyOf(request), request.policy);
    return;
  }
  const { mine, row } = found;
  if (row.latest.buildId === mine.buildId) return;
  if (await isBelow(found.own, mine, row.latest.buildSequence))
    throw olderBuild(request, row.latest, mine.buildSequence);
  if (row.latest.snapshotHash !== mine.snapshotHash)
    await compatible(found.own, request, row.latest.snapshotHash, options.isPointKnown);
  // asked only whether this build may (an answer, a poll's guard, a look before its take): nothing is taken
  if (options.stamps === false) return;
  // the stamp is the decision: a compare-and-set on the rank in the store, so a build that read a lower rank
  // a moment ago cannot continue what a higher one took in between
  await stampUnderLease(found.own, request, mine, options.lease);
}

/**
 * Whether this build may continue the execution, without taking it: `decideResume` up to its stamp (the same build,
 * snapshot, relation and rank), so a poll never claims what a resume of this build would refuse (ADR-0043).
 */
export async function mayContinue(
  own: OwnBuild | undefined,
  request: GateRequest,
): Promise<boolean> {
  try {
    await decideResume(own, request, { stamps: false });
    return true;
  } catch (error) {
    if (error instanceof ExecutionError.IncompatibleResume) return false;
    throw error;
  }
}

/** The refusal of a build whose rank is below that of the build that took the execution last. */
const olderBuild = (
  request: GateRequest,
  latest: BuildRef,
  rank: number,
): ExecutionError.IncompatibleResume =>
  refusal(request, [
    line(
      ResumeProblemCode.OlderBuild,
      `a build of a higher rank took this execution last (rank ${String(latest.buildSequence)}, this build is ${String(rank)}): it is left to that build — run agboss snapshots activate --build <buildId> to roll back`,
    ),
  ]);

const legacyOf = (request: GateRequest) => ({
  threadId: request.threadId,
  executionId: request.rootExecutionId,
  paused: request.paused,
  current: request.current,
});

/** The relation between the build that wrote the checkpoint and this one, at the node the execution rests at. */
async function compatible(
  own: OwnBuild,
  request: GateRequest,
  oldHash: string,
  isPointKnown = true,
): Promise<void> {
  const old = await own.oldSnapshot(oldHash);
  if (old.kind === "newer-format") {
    newerFormat(own, request, old.format);
    throw refusal(request, [
      line(
        ResumeProblemCode.NewerSnapshotFormat,
        `snapshot format ${String(old.format)} is newer than this build reads`,
      ),
    ]);
  }
  if (old.kind === "missing")
    throw refusal(request, [
      line(
        ResumeProblemCode.SnapshotMissing,
        "the snapshot of the build that wrote this checkpoint is not in the store",
      ),
    ]);
  if (!isPointKnown) return;
  const point = await request.point();
  if (point === undefined)
    throw refusal(request, [
      line(ResumeProblemCode.NodeUnknown, "where the execution rests could not be read"),
    ]);
  const problems = problemsAt(own, oldHash, old.snapshot, point, request.rootWorkflow);
  if (problems.length === 0) return;
  const lines = problems.map(lineOf);
  const verdict = request.policy?.({ ...legacyOf(request), problems: lines });
  if (verdict !== ResumeDecision.Resume) throw refusal(request, lines);
}
