import type { ApplicationClass } from "../../application/types.js";
import { ExecutionStatus } from "../../app/types.js";
import type { Class } from "../../components/injection.js";
import { withTestNetwork } from "../network-guard.js";
import { checkScenario, type Baseline } from "./chaos-checks.js";
import { recordChaosSummary, recordChaosViolation } from "./chaos-summary.js";
import { CrashRecoveryViolationError } from "./chaos-errors.js";
import { openRun } from "./chaos-run.js";
import { runScenario } from "./chaos-scenario.js";
import type {
  CrashRecoveryReport,
  DiscoveredSeam,
  SeamFaultPhase,
  SeamFaultReport,
} from "./chaos-report.js";
import type { ChaosRunOptions, VerifyCrashRecoveryOptions } from "./chaos-types.js";
import type { ArmedSeam } from "./seam-gate.js";

/**
 * `verifyCrashRecovery(Application, { setup, execute })` (#1623): a clean run discovers every
 * `Idempotency.runOnce` / `sendOnce` the execution reaches; then, for each seam and each of its
 * phases, a fresh run of two instances holds the primary there — after a `runOnce`'s effect
 * committed, after a `sendOnce`'s intent, after its `send` — freezes its lease, lets the other
 * instance take the tree over and end it, then thaws the primary, whose late continuation must be
 * refused. Each scenario must keep the invariants the fault suite checks across processes — one
 * owner (a takeover, the zombie fenced), effects once, no undo twice, the tree finished — and end as
 * the clean run did (`{ status, finish, output }`). In process, at `$0`, on the virtual clock.
 */

/** The phases a seam is held at. */
const phasesOf = (seam: DiscoveredSeam): readonly SeamFaultPhase[] =>
  seam.kind === "runOnce"
    ? ["after-fenced-write-zombie-takeover"]
    : ["after-intent-before-send-takeover", "after-send-before-complete-takeover"];

/** The clean run: its output (from its root's end event) and the seams it reached; `started` is told its root workflows, however it ends. */
async function baselineOf(
  application: Class,
  options: ChaosRunOptions,
  started: Set<string>,
): Promise<Baseline> {
  const run = await openRun(application, options);
  try {
    const result = await withTestNetwork(run.environment.networkPolicy, () =>
      options.execute(run.context),
    );
    const [end] = run.observer.ends;
    const output = end === undefined ? undefined : { status: ExecutionStatus.Finished, ...end };
    return { output, status: result.status, run };
  } finally {
    run.observer.started.forEach((name) => started.add(name));
    await run.environment.close();
  }
}

/** The seams to hold: the clean run's, filtered by `seams`; none fails closed. */
function seamsOf(baseline: Baseline, options: ChaosRunOptions): readonly DiscoveredSeam[] {
  const all = baseline.run.interceptor.discovered;
  const wanted = options.seams;
  const chosen = wanted === undefined ? all : all.filter((seam) => wanted.includes(seam.name));
  if (chosen.length === 0 && options.allowZeroSeams !== true)
    throw new CrashRecoveryViolationError({
      code: "chaos.no-idempotency-seams",
      detail: `the clean run reached ${String(all.length)} Idempotency seam(s)${wanted === undefined ? "" : `, none of ${wanted.join(", ")}`}: nothing would be verified — protect the effect with Idempotency.runOnce / sendOnce, or pass allowZeroSeams: true`,
    });
  return chosen;
}

/** Verifies the execution's recovery at every seam it reaches; the report, or the first violation thrown. Either is told to `agboss test --chaos` (#1625). */
export const verifyCrashRecovery = <TApplication extends Class>(
  application: ApplicationClass<TApplication>,
  options: VerifyCrashRecoveryOptions,
): Promise<CrashRecoveryReport> => verifyRecovery(application, options);

/** `verifyCrashRecovery`, for a run nobody wrote a scenario for as well. */
export async function verifyRecovery<TApplication extends Class>(
  application: ApplicationClass<TApplication>,
  options: ChaosRunOptions,
): Promise<CrashRecoveryReport> {
  const started = new Set<string>();
  try {
    const report = await verifiedRecovery(application, options, started);
    recordChaosSummary(report, [...started]);
    return report;
  } catch (error) {
    if (error instanceof CrashRecoveryViolationError) recordChaosViolation(error, [...started]);
    throw error;
  }
}

async function verifiedRecovery<TApplication extends Class>(
  application: ApplicationClass<TApplication>,
  options: ChaosRunOptions,
  started: Set<string>,
): Promise<CrashRecoveryReport> {
  const baseline = await baselineOf(application, options, started);
  const seams = seamsOf(baseline, options);
  const scenarios: SeamFaultReport[] = [];
  for (const seam of seams)
    for (const phase of phasesOf(seam)) {
      const armed: ArmedSeam = { seam, phase };
      const scenario = await runScenario(application, options, armed);
      const { report, recovered } = checkScenario(baseline, scenario, armed);
      if (recovered !== undefined) await options.assertRecovered?.(recovered, scenario.run.context);
      scenarios.push(report);
    }
  return {
    baselineStatus: baseline.status,
    ...(baseline.output === undefined ? {} : { baselineFinish: baseline.output.finish }),
    discoveredSeams: baseline.run.interceptor.discovered,
    scenariosRun: scenarios.length,
    scenarios,
  };
}
