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
const isDocumented = ({ stores }: Trial, id: string): boolean =>
  stores.unmarked.has(id) ||
  (stores.at("looked", id) < stores.at("landed", id) &&
    stores.at("claimed", id) < stores.at("marked", id));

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

/** The roots erased in the trial, and what they left. */
async function erasedOf(app: TestApp, trial: Trial) {
  const records = app.resolve(ExecutionRecordRepository);
  const erased = new Set<string>();
  const problems: string[] = [];
  for (const id of trial.stores.roots) {
    if (!(await isErasedRoot(records, id))) continue;
    erased.add(id);
    problems.push(...(await leftOf(app, id)));
  }
  return { erased, problems };
}

/** What an accepted root that nobody erased became: its record's status, or its row's. */
async function statusOf(app: TestApp, id: string): Promise<string> {
  const records = app.resolve(ExecutionRecordRepository);
  const queue = app.resolve(RootExecutionQueueRepository);
  const record = await records.findByTenantIdAndRunId("default", id);
  const row = await queue.findByTenantIdAndExecutionId("default", id);
  return record?.status ?? row?.status ?? "nothing";
}

/** What is wrong with an accepted root that ended — or did not — as `status`. */
function wrongEnd(trial: Trial, id: string, status: string): readonly string[] {
  const { cancelled, hasCancel, hasErasure, stores } = trial;
  const isUndisturbed =
    !hasCancel && !hasErasure && !stores.log.some((line) => line.endsWith("stalls"));
  const isCancelBroken =
    cancelled.includes(true) && stores.roots.size === 1 && status === "answered";
  return [
    ...(OVER.includes(status) ? [] : [`the accepted root ${id} is ${status}, not over`]),
    ...(isUndisturbed && status !== "answered"
      ? [`the accepted root ${id} is ${status}, and nobody cancelled it`]
      : []),
    ...(isCancelBroken ? [`a cancel said it was cancelled, the root ${id} was answered`] : []),
  ];
}

/** Roots that ran twice, or beside the one that was accepted. */
function ranTooOften(trial: Trial): readonly string[] {
  const starts = startsOf();
  const answered = new Set(trial.accepted.map(({ executionId }) => executionId));
  const beside = [...starts.keys()].filter((id) => !answered.has(id));
  const isBesideAllowed = starts.size <= 1 || beside.every((id) => isDocumented(trial, id));
  return [
    ...[...starts].flatMap(([id, times]) =>
      times > 1 ? [`the root ${id} ran its step ${String(times)} times`] : [],
    ),
    ...(isBesideAllowed
      ? []
      : [`${String(starts.size)} roots ran, refused ones among them: ${beside.join()}`]),
  ];
}

/** Every invariant `trial` broke. */
export async function problemsOf(app: TestApp, trial: Trial): Promise<readonly string[]> {
  const problems: string[] = [...ranTooOften(trial)];
  const waiting = await app.resolve(RootExecutionQueueRepository).countByStatus();
  if (waiting.queued + waiting.running > 0) problems.push(`rows left: ${JSON.stringify(waiting)}`);
  const { erased, problems: left } = await erasedOf(app, trial);
  problems.push(...left);
  for (const { executionId: id } of trial.accepted)
    if (!erased.has(id)) problems.push(...wrongEnd(trial, id, await statusOf(app, id)));
  return problems;
}
