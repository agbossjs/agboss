import { minutes } from "@agboss/core/units";
import { commandLineOf } from "./cli/command-line.js";
import type { OperatorSurface } from "./operator/operator-surface.js";

/** How long roots may wait for a variant before `agboss doctor` names it. */
const WAITING_TOO_LONG = minutes(2);

type Queued = Awaited<ReturnType<OperatorSurface["experiments"]["status"]>>["queued"][number];

const isLongWaiting = (one: Queued, nowMs: number): boolean =>
  nowMs - one.oldestQueuedAt.getTime() >= WAITING_TOO_LONG;

const abortOf = ({ experimentId, variantId }: Queued): string =>
  commandLineOf("experiments abort", [
    ["id", experimentId],
    ["variant", variantId],
    ["yes", true],
  ]);

const queuedOf = (one: Queued): string =>
  `${String(one.queued)} ${one.isShadowDryRun ? "shadows" : "roots"}`;

/** What the status says of a variant's queue: since when nobody has taken the first of it and, after a while, how to end that. */
export function waitingFor(one: Queued, nowMs: number): string {
  const since = `${one.variantId}: ${queuedOf(one)} queued, no worker has taken the first since ${one.oldestQueuedAt.toISOString()}`;
  return isLongWaiting(one, nowMs)
    ? `${since}; if none will, end the variant: ${abortOf(one)}`
    : since;
}

/** The most experiments one look reads. */
const LIMIT = 1000;

/** What `agboss doctor` says of an open experiment: a variant whose roots wait, or that nobody monitors it. */
export interface WaitingVariant {
  readonly check: "experiments";
  readonly level: "warn";
  readonly message: string;
  readonly code: string;
  readonly fix: string;
}

/**
 * The open experiments nobody monitors, and their variants whose roots or shadows wait (#1665): no worker has their build or profile, or every one that
 * has is busy. An experiment that ended since it was listed is left out by what still waits for it, not by its status.
 */
export async function waitingVariants(
  experiments: Pick<OperatorSurface["experiments"], "list" | "status">,
  nowMs: number,
): Promise<readonly WaitingVariant[]> {
  const open = await experiments.list({ statuses: ["active", "promoted"], limit: LIMIT });
  const reports = await Promise.all(open.map((one) => experiments.status(one.experimentId)));
  const unmonitored = reports
    .filter((report) => !report.isMonitored)
    .map(({ experiment: { experimentId } }): WaitingVariant => ({
      check: "experiments",
      level: "warn",
      message: `no instance monitors experiment ${experimentId}: no guardrail and no spend cap of a split acts`,
      code: "experiment.unmonitored",
      fix: `start a worker, or ${commandLineOf("experiments abort", [
        ["id", experimentId],
        ["yes", true],
      ])}`,
    }));
  const waiting = reports
    .flatMap((report) => report.queued)
    .filter((one) => isLongWaiting(one, nowMs))
    .map((one): WaitingVariant => {
      const { experimentId, variantId, targetProfile, targetBuildId = "" } = one;
      const target =
        targetProfile === undefined ? `build ${targetBuildId}` : `profile ${targetProfile}`;
      return {
        check: "experiments",
        level: "warn",
        message: `${queuedOf(one)} of variant ${variantId} (experiment ${experimentId}) wait since ${one.oldestQueuedAt.toISOString()} for a worker with ${target}`,
        code: "experiment.variant-waiting",
        fix: `start a worker with ${target}, or ${abortOf(one)}`,
      };
    });
  return [...unmonitored, ...waiting];
}
