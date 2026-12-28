import { ExecutionRole } from "../app/execution-role.js";
import {
  DeploySeverity,
  DeployTarget,
  type DeployFacts,
  type DeployProblem,
  type DeployUnit,
  type ScaleTrigger,
  type TriggerQuestion,
} from "./deploy-model.js";
import type { KedaWakeQuery } from "./keda-queries.js";
import type { Reading } from "./deploy-read.js";
import type { Parsed } from "./manifest-read.js";

/** The KEDA scalers whose target is an amount of queued work for one instance, and the metadata that names it. */
const THRESHOLD_FIELDS: ReadonlyMap<string, string> = new Map([
  ["prometheus", "threshold"],
  ["postgresql", "targetQueryValue"],
  ["mysql", "queryValue"],
  ["mongodb", "queryValue"],
]);

/** The scalers that measure the instances themselves, or the clock: work left in the store changes none of them. */
const BLIND_SCALERS = new Set(["cpu", "memory", "cron"]);

/** The threshold a trigger's metadata spells: texts alone, as KEDA takes them, a fraction allowed. */
function thresholdOf(trigger: Parsed, field: string, reading: Reading): number | undefined {
  const text = reading.text(trigger, "metadata", field);
  if (text === undefined) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  reading.unreadable(`metadata.${field}`, `is ${JSON.stringify(text)}, which spells no number`);
  return undefined;
}

/** The scalers that ask a database a query. */
const DATABASE_SCALERS = new Set(["postgresql", "mysql", "mongodb"]);

/** What a database trigger asks, and from how much work on. */
function questionOf(trigger: Parsed, type: string, reading: Reading): TriggerQuestion | undefined {
  if (!DATABASE_SCALERS.has(type)) return undefined;
  const field = (name: string) => reading.text(trigger, "metadata", name);
  return {
    query: field("query"),
    collection: field("collection"),
    database: field("dbName"),
    activation: field("activationTargetQueryValue") ?? field("activationQueryValue"),
  };
}

/** Whether the trigger asks the driver's own wake query, of all its work, and wakes the pool for the first piece of it. */
function asksWakeQuery(trigger: ScaleTrigger, facts: DeployFacts): boolean {
  return [facts.wakeQuery, facts.wholeWakeQuery].some((one) => asksQuery(trigger, one));
}

function asksQuery({ type, asks }: ScaleTrigger, wakeQuery: KedaWakeQuery | undefined): boolean {
  if (asks === undefined || wakeQuery?.scaler !== type) return false;
  const isSame = asks.query?.trim() === wakeQuery.query.trim();
  // the SQL scalers name a database for their connection alone
  const isThere =
    type !== "mongodb" ||
    (asks.collection === wakeQuery.collection && asks.database === wakeQuery.database);
  // Stryker disable next-line StringLiteral: equivalent: Number("0") === 0 === Number("")
  return isSame && isThere && Number(asks.activation ?? "0") === 0;
}

/** The triggers of a `ScaledObject`; one that does not say its type is a problem. */
export const triggersOf = (document: Parsed, reading: Reading): readonly ScaleTrigger[] =>
  reading.list(document, "spec", "triggers").flatMap((trigger) => {
    const type = reading.text(trigger, "type");
    if (type === undefined) {
      reading.unreadable("a trigger of a ScaledObject", "names no type");
      return [];
    }
    const field = THRESHOLD_FIELDS.get(type);
    const known = reading.problems.length;
    const threshold = field === undefined ? undefined : thresholdOf(trigger, field, reading);
    // a threshold that could not be read is said once
    const isCompared = field !== undefined && reading.problems.length === known;
    return [{ type, threshold, isCompared, asks: questionOf(trigger, type, reading) }];
  });

const MISSING = "deploy.scale-to-zero-missing-store-trigger";

/** Why nothing wakes a workload that may be at zero; `undefined` when a trigger may. */
function sleepsBecause(unit: DeployUnit, { backend }: DeployFacts): string | undefined {
  if (unit.target !== DeployTarget.Kubernetes)
    return "nothing on this platform starts an instance for work that is left in the store: keep at least one";
  if (unit.isPausedAtZero === true)
    return "its ScaledObject is paused there (autoscaling.keda.sh/paused-replicas): no trigger wakes it until the annotation is gone";
  if ((unit.triggers ?? []).some(({ type }) => !BLIND_SCALERS.has(type))) return undefined;
  return `no KEDA trigger can see the work left in the application's store${backend === undefined ? "" : ` (${backend})`}: cpu, memory and cron do not`;
}

/** #786: at zero nobody reads the store but the autoscaler, so work left in it would wait for ever. */
function wakeProblem(unit: DeployUnit, facts: DeployFacts): readonly DeployProblem[] {
  if (unit.minReplicas !== 0) return [];
  const { file, name } = unit;
  const why = sleepsBecause(unit, facts);
  if (why !== undefined)
    return [
      {
        code: MISSING,
        severity: DeploySeverity.Error,
        file,
        message: `${name} may be at zero, and ${why}. With no instance alive nobody takes a queued or handed-over execution, a due schedule or a due pause`,
      },
    ];
  if (
    (
      unit.triggers ??
      // Stryker disable next-line ArrayDeclaration: sleepsBecause returns non-undefined when unit.triggers is undefined
      []
    ).some((trigger) => asksWakeQuery(trigger, facts))
  )
    return [];
  const types = [
    ...new Set(
      (
        unit.triggers ??
        // Stryker disable next-line ArrayDeclaration: sleepsBecause returns non-undefined when unit.triggers is undefined
        []
      ).map(({ type }) => type),
    ),
  ].join(", ");
  return [
    {
      code: "deploy.wake-query-not-verified",
      severity: DeploySeverity.Unverified,
      file,
      message: `${name} may be at zero, and whether its triggers (${types}) see all the work that waits with no instance alive (queued and handed-over executions, due schedules, due pauses) is not checked. agboss deploy generate --keda writes the one that does; a minimum of 1 settles it too`,
    },
  ];
}

/** R7: an instance runs `maxConcurrentSteps` at once, so that is the work to add one for. */
const thresholdProblems = (unit: DeployUnit, facts: DeployFacts): readonly DeployProblem[] =>
  // Stryker disable next-line ArrayDeclaration: a placeholder string has undefined isCompared and is filtered out
  (unit.triggers ?? [])
    .filter(({ isCompared, threshold }) => isCompared && threshold !== facts.maxConcurrentSteps)
    .map(({ type, threshold }) => ({
      code: "deploy.keda-threshold-mismatch",
      severity: DeploySeverity.Warning,
      file: unit.file,
      message: `the ${type} trigger of ${unit.name} ${threshold === undefined ? "names no threshold" : `adds an instance per ${String(threshold)}`}; an instance runs maxConcurrentSteps ${String(facts.maxConcurrentSteps)}`,
    }));

/** What the autoscaler of the workloads that run the background duties must be told. */
export const kedaProblems = (
  units: readonly DeployUnit[],
  facts: DeployFacts,
): readonly DeployProblem[] =>
  units
    .filter(({ role }) => role === ExecutionRole.All || role === ExecutionRole.Worker)
    .flatMap((unit) => [
      ...wakeProblem(unit, facts),
      ...(facts.maxConcurrentSteps === undefined ? [] : thresholdProblems(unit, facts)),
    ]);
