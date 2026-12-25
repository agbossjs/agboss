import { lazyLoad } from "../infrastructure/clock.js";

/**
 * The modules the core loads on first use (`lazyLoad(import(…))`) that every test which starts an
 * application and runs an execution loads (#1650). Under vitest a first load goes through vite's
 * module runner, and a project's tests run the core inlined (`agbossVitest()`): the first
 * `app.execute` of a test file loaded about a hundred and fifty modules, inside the test's own 5 s
 * (0.4 s on a developer machine, over 5 s on a loaded CI runner: "Test timed out in 5000ms" on the
 * first test of a cold file). Loading them in the setup file moves the same work out of the test's
 * time budget; it does not make it smaller, and a file that never executes pays for it too, which is
 * why the preset asks for it (`AGBOSS_WARM_EXECUTION`) and the core's own tests do not.
 *
 * One entry per module that a `lazyLoad` loads; each pulls its own static imports with it. A module
 * missing from the list is only loaded later, never wrongly.
 */

/** The environment variable with which a project's preset asks the setup file for the warm-up. */
export const WARM_EXECUTION_VARIABLE = "AGBOSS_WARM_EXECUTION";

const WARM_LOADERS: readonly (() => Promise<unknown>)[] = [
  () => lazyLoad(import("../app/audit-log.js")),
  () => lazyLoad(import("../app/budgets-of.js")),
  () => lazyLoad(import("../app/cancel-queued.js")),
  () => lazyLoad(import("../app/cancel-requests.js")),
  () => lazyLoad(import("../app/cancel-watch.js")),
  () => lazyLoad(import("../app/compensation/finish-check.js")),
  () => lazyLoad(import("../app/compensation/root-losses.js")),
  () => lazyLoad(import("../app/compensation/root-unwind.js")),
  () => lazyLoad(import("../app/ended-expectations.js")),
  () => lazyLoad(import("../app/erase-data.js")),
  () => lazyLoad(import("../app/file-save-guard.js")),
  () => lazyLoad(import("../app/lost-passes-at-take.js")),
  () => lazyLoad(import("../app/pause-notice-delivery.js")),
  () => lazyLoad(import("../app/reflection-hook.js")),
  () => lazyLoad(import("../app/remote/child-eligibility.js")),
  () => lazyLoad(import("../app/remote/child-losses.js")),
  () => lazyLoad(import("../app/remote/root-eligibility.js")),
  () => lazyLoad(import("../app/remote/root-workers.js")),
  () => lazyLoad(import("../app/steer-end.js")),
  () => lazyLoad(import("../app/stream-observer.js")),
  () => lazyLoad(import("../app/stream-recording.js")),
  () => lazyLoad(import("../application/compose-instance.js")),
  () => lazyLoad(import("../application/experiment-readers.js")),
  () => lazyLoad(import("../application/experiment-watch.js")),
  () => lazyLoad(import("../application/hold-policy-wiring.js")),
  () => lazyLoad(import("../application/instance-expectations.js")),
  () => lazyLoad(import("../application/instance-experiments.js")),
  () => lazyLoad(import("../application/instance-steps.js")),
  () => lazyLoad(import("../application/pause-reflection.js")),
  () => lazyLoad(import("../application/pause-stalled-look.js")),
  () => lazyLoad(import("../application/pending-call-look.js")),
  () => lazyLoad(import("../application/schedule-worker.js")),
  () => lazyLoad(import("../application/start-workflows.js")),
  () => lazyLoad(import("../application/variant-availability.js")),
  () => lazyLoad(import("../components/tool-link-rules.js")),
  () => lazyLoad(import("../experiments/experiment-monitor.js")),
  () => lazyLoad(import("../experiments/rollup-hours.js")),
  () => lazyLoad(import("../files/guarded-files.js")),
  () => lazyLoad(import("../flow/analyse/rules/hold-policy-rules.js")),
  () => lazyLoad(import("../flow/runtime/compensation/unwinding-marks.js")),
  () => lazyLoad(import("../flow/runtime/runners/answer-guard.js")),
  () => lazyLoad(import("../flow/runtime/runners/question.js")),
  () => lazyLoad(import("../graph/agent-loop/call-reminders.js")),
  () => lazyLoad(import("../graph/agent-loop/ran-call.js")),
  () => lazyLoad(import("../graph/agent-loop/reminder-envelope.js")),
  () => lazyLoad(import("../graph/agent-loop/steer-delivery.js")),
  () => lazyLoad(import("../graph/agent-loop/tool-error-hooks.js")),
  () => lazyLoad(import("../health/application-health.js")),
  () => lazyLoad(import("../infrastructure/in-memory-fence-gc.js")),
  () => lazyLoad(import("../infrastructure/in-memory-outbound-call-settle.js")),
  () => lazyLoad(import("../infrastructure/in-memory-reflection-store.js")),
  () => lazyLoad(import("../infrastructure/in-memory-steer.js")),
  () => lazyLoad(import("../infrastructure/outbound-call-changes.js")),
  () => lazyLoad(import("../infrastructure/retention-sweep.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-child-queue-watch.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-ended-tree-gc.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-erase-marked.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-erasure-claim.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-fence-gc.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-lease-wait.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-outbound-call-settle.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-reflection-store.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-steer.js")),
  () => lazyLoad(import("../infrastructure/sqlite/sqlite-unused-id.js")),
  () => lazyLoad(import("../infrastructure/tree-data-probe.js")),
  () => lazyLoad(import("../manifest/start-check.js")),
  () => lazyLoad(import("../memory/assembly.js")),
  () => lazyLoad(import("../reflection/recorder.js")),
  () => lazyLoad(import("../schedules/schedule-rules.js")),
  () => lazyLoad(import("../tools/mcp/connect.js")),
];

/**
 * Loads the modules an execution loads lazily, one after the other. Started all at once they never
 * finished under vitest (measured, #1650): they import each other, and the imports wait for each other.
 */
export async function warmExecution(): Promise<void> {
  for (const load of WARM_LOADERS) await load();
}
