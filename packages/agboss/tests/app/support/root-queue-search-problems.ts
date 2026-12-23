import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { ExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../../src/infrastructure/root-execution-queue.repository.js";
import type { TestApp } from "../../../src/testing/index.js";
import { seen } from "../fixtures/run-input.workflow.js";
import type { Trial } from "./root-queue-search-trial.js";

/** What the random interleaving search of `app.enqueue` (#1609) holds true once a trial is at rest; each broken one in words. */

const OVER = ["answered", "cancelled", "failed", "stopped", "guarded"];

/** How many times each root ran its step. */
function startsOf(): ReadonlyMap<string, number> {
  const starts = new Map<string, number>();
  for (const event of seen.events) {
    if (!event.startsWith("action-start:")) continue;
    const id = event.slice("action-start:".length);
    starts.set(id, (starts.get(id) ?? 0) + 1);
  }
  return starts;
}

/** Whether a refused root may have run (ADR-0045): its mark was not written, or its save landed after the look and was claimed before the mark. */
const isDocumented = ({ unmarked, at }: Trial, id: string): boolean =>
  unmarked.has(id) || (at("looked", id) < at("landed", id) && at("claimed", id) < at("marked", id));

/** Whether the root's tree was erased: a write of it says so. */
const isErasedRoot = (records: ExecutionRecordRepository, rootExecutionId: string) =>
  records.builds
    .stampExecution({
      ...{ tenantId: "default", rootExecutionId, application: "probe" },
      build: { buildId: "probe", snapshotHash: "probe", buildSequence: 0 },
    })
    .then(
      () => false,
      (error: unknown) => error instanceof ExecutionError.Erased,
    );

/** What an erased root left behind. */
async function leftOf(app: TestApp, id: string): Promise<readonly string[]> {
  const records = app.resolve(ExecutionRecordRepository);
  const row = await app
    .resolve(RootExecutionQueueRepository)
    .findByTenantIdAndExecutionId("default", id);
  const left: string[] = [];
  if ((await records.findByTenantIdAndRunId("default", id)) !== undefined) left.push("its record");
  if ((await records.builds.executionBuild("default", id)) !== undefined) left.push("its stamp");
  if (row !== undefined && (row.erased !== true || row.payload !== null)) left.push("its row");
  return left.map((what) => `the erased root ${id} left ${what}`);
}

/** Every invariant `trial` broke. */
export async function problemsOf(app: TestApp, trial: Trial): Promise<readonly string[]> {
  const records = app.resolve(ExecutionRecordRepository);
  const queue = app.resolve(RootExecutionQueueRepository);
  const { accepted, roots, cancelled } = trial;
  const problems: string[] = [];
  const starts = startsOf();
  for (const [id, times] of starts)
    if (times > 1) problems.push(`the root ${id} ran its step ${String(times)} times`);
  const waiting = await queue.countByStatus();
  if (waiting.queued + waiting.running > 0) problems.push(`rows left: ${JSON.stringify(waiting)}`);

  const erased = new Set<string>();
  for (const id of roots) if (await isErasedRoot(records, id)) erased.add(id);
  for (const id of erased) problems.push(...(await leftOf(app, id)));

  const isUndisturbed =
    !trial.hasCancel && !trial.hasErasure && !trial.log.some((line) => line.endsWith("stalls"));
  for (const { executionId: id } of accepted) {
    if (erased.has(id)) continue;
    const record = await records.findByTenantIdAndRunId("default", id);
    const row = await queue.findByTenantIdAndExecutionId("default", id);
    const status = record?.status ?? row?.status ?? "nothing";
    if (!OVER.includes(status)) problems.push(`the accepted root ${id} is ${status}, not over`);
    if (isUndisturbed && status !== "answered")
      problems.push(`the accepted root ${id} is ${status}, and nobody cancelled it`);
    if (cancelled.includes(true) && roots.size === 1 && status === "answered")
      problems.push(`a cancel said it was cancelled, the root ${id} was answered`);
  }
  const answered = new Set(accepted.map(({ executionId }) => executionId));
  const beside = [...starts.keys()].filter((id) => !answered.has(id));
  if (starts.size > 1 && !beside.every((id) => isDocumented(trial, id)))
    problems.push(`${String(starts.size)} roots ran, refused ones among them: ${beside.join()}`);
  return problems;
}
