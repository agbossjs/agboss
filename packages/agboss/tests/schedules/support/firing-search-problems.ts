import {
  ScheduleRepository,
  type ScheduleDefinition,
  type ScheduleEvaluation,
} from "../../../src/infrastructure/schedule.repository.js";
import { RootExecutionQueueRepository } from "../../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleOverlapPolicy } from "../../../src/schedules/schedule-policies.js";
import { ScheduleSkipReason } from "../../../src/schedules/schedule-plan.js";
import type { TestApp } from "../../../src/testing/index.js";
import { minutes } from "../../../src/units/index.js";
import { logged } from "../../helpers/log.js";
import { runs } from "../fixtures/firing.application.js";
import { KEY, SKEW, type FiringTrial, type TrialPolicies } from "./firing-search-trial.js";

/**
 * What the random search of the schedules' firing (#1615) holds true at rest, worked out from what ran, what the stores
 * answered and what the log says — never from the scheduler's own state. Each broken one in words.
 */

const EVERY = minutes(5);

interface Execution {
  readonly slot: number;
  readonly from: number;
  readonly to: number;
}

/** The executions that ran; one a recovery ran again is one execution, from its first step to its last. */
function executionsOf(): ReadonlyMap<string, Execution> {
  const executions = new Map<string, Execution>();
  for (const { executionId, slot, from, to = from } of runs.began) {
    const known = executions.get(executionId);
    executions.set(executionId, {
      slot: Date.parse(slot),
      from: known?.from ?? from,
      to: Math.max(known?.to ?? 0, to),
    });
  }
  return executions;
}

const timeOf = (at: number): string => new Date(at).toISOString().slice(0, 19);

/** One slot starts one execution, and only a real slot starts any. */
function doubles(executions: ReadonlyMap<string, Execution>): readonly string[] {
  const bySlot = new Map<number, string[]>();
  for (const [id, { slot }] of executions) bySlot.set(slot, [...(bySlot.get(slot) ?? []), id]);
  return [...bySlot].flatMap(([slot, ids]) => [
    ...(ids.length > 1 ? [`the slot ${timeOf(slot)} ran ${ids.join(" and ")}`] : []),
    ...(slot % EVERY === 0 ? [] : [`${timeOf(slot)} is no slot`]),
  ]);
}

/**
 * Without `AllowParallel` no execution begins before the one before it is over: when its last step ended, or when the queue says
 * that it did. A worker that was frozen past its lease works on after another one answered its execution, and writes nothing.
 */
async function overlaps(
  app: TestApp,
  executions: ReadonlyMap<string, Execution>,
): Promise<readonly string[]> {
  const queue = app.resolve(RootExecutionQueueRepository);
  const sorted = [...executions].sort(([, a], [, b]) => a.from - b.from);
  const problems: string[] = [];
  for (const [index, [id, one]] of sorted.entries()) {
    const before = sorted[index - 1];
    if (before === undefined || before[1].to <= one.from) continue;
    const row = await queue.findByTenantIdAndExecutionId("default", before[0]);
    const endedAt = row?.endedAt?.getTime() ?? Number.POSITIVE_INFINITY;
    if (endedAt > one.from)
      problems.push(
        `${id} of ${timeOf(one.slot)} began ${timeOf(one.from)}, before ${before[0]} was over: ${timeOf(before[1].to)}, ${String(row?.endedAt?.toISOString())}`,
      );
  }
  return problems;
}

const evaluationsIn = ({ stores }: FiringTrial): readonly ScheduleEvaluation[] =>
  stores.seen
    .filter(({ op, answer }) => op === "commitEvaluation" && answer === "committed")
    .map(({ args }) => args[1] as ScheduleEvaluation);

/** A fire that is committed ran; one that was given up never did. */
function promises(trial: FiringTrial, executions: ReadonlyMap<string, Execution>) {
  return evaluationsIn(trial).flatMap(({ fired, givenUp }) => [
    ...(fired !== undefined && trial.erasedAt === undefined && !executions.has(fired.executionId)
      ? [`the slot ${timeOf(fired.slotAt.getTime())} is in the ledger and never ran`]
      : []),
    ...(givenUp !== undefined && executions.has(givenUp.executionId)
      ? [`${givenUp.executionId} was given up and ran`]
      : []),
  ]);
}

/** The slots the log says started nothing. */
const toldOf = (): number =>
  logged
    .filter(({ code }) => code === "schedule.slots-skipped")
    .reduce(
      (sum, { attributes = {} }) =>
        sum +
        Object.values(ScheduleSkipReason).reduce((n, one) => n + Number(attributes[one] ?? 0), 0),
      0,
    );

/** The first slot any instance declared. */
const firstSlotOf = ({ stores }: FiringTrial): number =>
  Math.min(
    ...stores.seen
      .filter(({ op }) => op === "declare")
      .flatMap(({ args }) => args[1] as readonly ScheduleDefinition[])
      .map(({ nextFireAt }) => nextFireAt?.getTime() ?? Number.POSITIVE_INFINITY),
  );

/** No slot vanishes: up to the last one looked at, each ran or is said in the log. */
function vanished(
  trial: FiringTrial,
  executions: ReadonlyMap<string, Execution>,
  lastSlotAt: number,
): readonly string[] {
  const slots = (lastSlotAt - firstSlotOf(trial)) / EVERY + 1;
  const told = toldOf();
  const accounted = new Set([...executions.values()].map(({ slot }) => slot)).size + told;
  const isRight = trial.stores.hasFaults ? accounted >= slots : accounted === slots;
  return isRight
    ? []
    : [`${String(slots)} slots, ${String(executions.size)} ran and ${String(told)} are said`];
}

/** No slot that came due while the operator held the schedule runs, unless the resume asked for the last one. */
function paused({ pauses }: FiringTrial, executions: ReadonlyMap<string, Execution>) {
  return pauses.flatMap(({ from, to, catchesUp }) => {
    const ran = [...executions.values()].filter(({ slot }) => slot > from + SKEW && slot <= to);
    return ran.length > (catchesUp ? 1 : 0)
      ? [`${ran.map(({ slot }) => timeOf(slot)).join(", ")} ran, due during a pause`]
      : [];
  });
}

/** After the erasure nothing begins; without one the schedule is alive: the quiet slots all ran, and nothing is left open. */
async function atRest(app: TestApp, trial: FiringTrial, ran: ReadonlyMap<string, Execution>) {
  const row = (await app.resolve(ScheduleRepository).list(KEY.application))[0];
  const { queued, running } = await app.resolve(RootExecutionQueueRepository).countByStatus();
  const problems = queued + running === 0 ? [] : [`${String(queued + running)} roots are left`];
  if (row?.reserved !== undefined) problems.push("a fire is still reserved");
  const { erasedAt, calmFrom } = trial;
  if (erasedAt !== undefined) {
    const late = [...ran.values()].filter(({ from }) => from > erasedAt);
    return [...problems, ...late.map(({ slot }) => `${timeOf(slot)} ran after the erasure`)];
  }
  if (row?.bufferedSlotAt !== undefined) problems.push("a slot is still kept");
  const slots = new Set([...ran.values()].map(({ slot }) => slot));
  for (let slot = Math.ceil(calmFrom / EVERY) * EVERY; slot < calmFrom + minutes(10); slot += EVERY)
    if (!slots.has(slot)) problems.push(`the quiet slot ${timeOf(slot)} did not run`);
  return problems;
}

export async function firingProblemsOf(
  app: TestApp,
  trial: FiringTrial,
  { overlapPolicy }: TrialPolicies,
): Promise<readonly string[]> {
  const executions = executionsOf();
  const row = (await app.resolve(ScheduleRepository).list(KEY.application))[0];
  return [
    ...doubles(executions),
    ...(overlapPolicy === ScheduleOverlapPolicy.AllowParallel
      ? []
      : await overlaps(app, executions)),
    ...promises(trial, executions),
    ...paused(trial, executions),
    ...(trial.erasedAt === undefined
      ? vanished(trial, executions, row?.lastSlotAt?.getTime() ?? 0)
      : []),
    ...(await atRest(app, trial, executions)),
  ];
}
