import { ExecutionStatus } from "../../app/types.js";
import { CrashRecoveryViolationError, type CrashRecoverySite } from "./chaos-errors.js";
import type { ChaosRun } from "./chaos-run.js";
import { isFenced, type ZombieEnd } from "./chaos-scenario.js";
import type { RootEnd } from "./chaos-observer.js";
import type { SeamCounts } from "./seam-interceptor.js";
import type { ExecutionLeaseTakeoverEvent } from "../../flow/observers/audit-log.js";
import type { RecoveredOutput, SeamFaultReport } from "./chaos-report.js";
import type { ArmedSeam } from "./seam-gate.js";
import { defined } from "../defined.js";

/**
 * The invariants of one scenario (#1623), against the clean run: effects once (each seam's
 * `execute` / `send` and each `recordSideEffect` key no more often than the clean run), no undo
 * twice, the tree ended by the other instance, the same `{ status, finish, output }`, the zombie
 * refused. The first broken one throws `CrashRecoveryViolationError` naming the seam and the phase.
 */

/** What the checks read of a run: its seams' counts, its side effects, what its observer heard. */
export interface CheckedRun {
  readonly interceptor: { readonly counts: ReadonlyMap<string, SeamCounts> };
  readonly sideEffects: ReadonlyMap<string, number>;
  readonly observer: {
    readonly undone: ReadonlyMap<string, number>;
    readonly ends: readonly RootEnd[];
    readonly failures: readonly Error[];
    readonly takeovers: readonly Pick<ExecutionLeaseTakeoverEvent, "token" | "previousToken">[];
  };
}

/** What the clean run left to compare with: its run whole by default, what the checks read of it at the least. */
export interface Baseline<TRun extends CheckedRun = ChaosRun> {
  readonly output: RecoveredOutput | undefined;
  readonly status: ExecutionStatus;
  readonly run: TRun;
}

const fail = (
  site: CrashRecoverySite,
  code: CrashRecoveryViolationError["code"],
  detail: string,
) => {
  throw new CrashRecoveryViolationError({ code, site, detail });
};

/** Every seam's `execute` (runOnce) and, under a lookup recovery, `send` (sendOnce): no more than in the clean run. */
function checkSeams(baseline: CheckedRun, run: CheckedRun, site: CrashRecoverySite): void {
  for (const [name, counts] of run.interceptor.counts) {
    const before = baseline.interceptor.counts.get(name);
    const executes = before?.executes ?? 0;
    const sends = before?.sends ?? 0;
    if (counts.executes > executes)
      fail(
        site,
        "chaos.duplicate-side-effect",
        `runOnce "${name}" executed ${String(counts.executes)} times, ${String(executes)} in the clean run`,
      );
    if (counts.isLookup && counts.sends > sends)
      fail(
        site,
        "chaos.duplicate-side-effect",
        `sendOnce "${name}" sent ${String(counts.sends)} times, ${String(sends)} in the clean run (reconciled ${String(counts.reconciles)} times)`,
      );
  }
}

/** Every `recordSideEffect` key no more than in the clean run; no undo ended twice. */
function checkEffects(baseline: CheckedRun, run: CheckedRun, site: CrashRecoverySite): void {
  for (const [key, count] of run.sideEffects) {
    const before = baseline.sideEffects.get(key) ?? 0;
    if (count > before)
      fail(
        site,
        "chaos.duplicate-side-effect",
        `side effect "${key}" happened ${String(count)} times, ${String(before)} in the clean run`,
      );
  }
  for (const [key, count] of run.observer.undone)
    if (count > 1)
      fail(site, "chaos.undo-twice", `the undo of ${key} ended ${String(count)} times`);
}

/** The tree ended once, by the other instance, as the clean run did. */
function checkEnd(
  baseline: Baseline<CheckedRun>,
  run: CheckedRun,
  site: CrashRecoverySite,
): RecoveredOutput | undefined {
  if (baseline.status !== ExecutionStatus.Finished) return undefined;
  const [end] = run.observer.ends;
  if (end === undefined) {
    const failure = run.observer.failures[0];
    return fail(
      site,
      "chaos.tree-unfinished",
      failure === undefined
        ? "no instance ended the tree after the takeover"
        : `the tree failed after the takeover: ${failure.message}`,
    );
  }
  // a finished clean run told its end
  const expected = defined(baseline.output);
  const recovered = { status: ExecutionStatus.Finished, ...end };
  if (JSON.stringify(recovered) !== JSON.stringify(expected))
    fail(
      site,
      "chaos.output-mismatch",
      `the recovered run ended at ${end.finish} with ${JSON.stringify(end.output)}, the clean run at ${expected.finish} with ${JSON.stringify(expected.output)}`,
    );
  return recovered;
}

/** The thawed primary was refused. */
function checkZombie(scenario: { readonly zombie: ZombieEnd }, site: CrashRecoverySite): void {
  const { zombie } = scenario;
  if (!zombie.isSettled) fail(site, "chaos.zombie-not-fenced", "the thawed primary never ended");
  if (!isFenced(zombie.error)) {
    const ended = zombie.error instanceof Error ? zombie.error.message : "a result";
    fail(site, "chaos.zombie-not-fenced", `the thawed primary ended with ${ended}`);
  }
}

/** The scenario's report from its counts and its takeover (both there: its seam was reached, its tree taken over). */
function reportOf(run: CheckedRun, armed: ArmedSeam, isMatched: boolean): SeamFaultReport {
  const takeover = defined(run.observer.takeovers[0]);
  const counts = defined(run.interceptor.counts.get(armed.seam.name));
  return {
    seam: armed.seam,
    faultPhase: armed.phase,
    // a store that does not say the previous holder's token reads as 0
    primaryToken: takeover.previousToken ?? 0,
    takeoverToken: takeover.token,
    executeCallCount: armed.seam.kind === "runOnce" ? counts.executes : counts.sends,
    reconcileCallCount: counts.reconciles,
    zombieFenced: true,
    sideEffectCounts: Object.fromEntries(run.sideEffects),
    outputMatchesBaseline: isMatched,
  };
}

/** Checks one scenario; its report and the output it recovered. */
export function checkScenario(
  baseline: Baseline<CheckedRun>,
  scenario: { readonly run: CheckedRun; readonly zombie: ZombieEnd },
  armed: ArmedSeam,
): { readonly report: SeamFaultReport; readonly recovered: RecoveredOutput | undefined } {
  const { run } = scenario;
  const site = { seam: armed.seam, faultPhase: armed.phase };
  checkSeams(baseline.run, run, site);
  checkEffects(baseline.run, run, site);
  const recovered = checkEnd(baseline, run, site);
  if (run.observer.takeovers.length === 0)
    fail(site, "chaos.tree-unfinished", "no instance took the tree over");
  checkZombie(scenario, site);
  return { report: reportOf(run, armed, recovered !== undefined), recovered };
}
