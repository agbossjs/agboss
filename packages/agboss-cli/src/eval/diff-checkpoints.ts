import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readResumeSnapshots,
  restingPointsOf,
  restingProblems,
  type ResumeReading,
} from "@agboss/core/internal";
import { textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";

/** The resting points of the base build against the candidate's snapshot (#1031, #1465): the relation, by names and fields, never a value. */

type ReadSnapshot = Extract<ResumeReading, { readonly kind: "snapshots" }>["snapshots"][number];

/** What the candidate can continue of what rests under the base build. */
export interface CheckpointPoint {
  readonly workflow: string;
  readonly node: string;
  /** How many executions rest here; none when the snapshot carries no counts. */
  readonly resting?: number;
  readonly isContinuable: boolean;
  readonly problems: readonly { readonly code: string; readonly message: string }[];
}

type ReadSnapshot = Extract<ResumeReading, { readonly kind: "snapshots" }>["snapshots"][number];

/** The snapshots a file holds, or why it holds none. */
export function snapshotsOf(
  context: CommandContext,
  option: string,
): readonly ReadSnapshot[] | undefined {
  const path = textOption(context.values, option);
  if (path === undefined) return undefined;
  let text: string;
  try {
    text = readFileSync(resolve(context.io.cwd, path), "utf8");
  } catch {
    throw usageError("eval diff", "usage.option-value", `--${option} ${path}: no such file`);
  }
  const reading = readResumeSnapshots(text);
  if (reading.kind !== "snapshots")
    throw new CliError(
      "usage",
      "eval.snapshot-invalid",
      `${path} holds no resume snapshot${reading.kind === "invalid" ? `: ${reading.reason}` : ""}`,
      { hint: "agboss describe --json, or agboss snapshots export --json" },
    );
  return reading.snapshots;
}

/** For every point where an execution of a base snapshot rests, whether the candidate snapshot continues it. */
export function checkpointsOf(
  base: readonly ReadSnapshot[],
  candidate: ReadSnapshot,
): readonly CheckpointPoint[] {
  return base.flatMap((earlier) => {
    const counts = new Map(
      earlier.resting.map((one) => [`${one.workflow}\u0000${one.node}`, one.count] as const),
    );
    return restingPointsOf(earlier.snapshot).flatMap((point): CheckpointPoint[] => {
      const count = counts.get(`${point.workflow}\u0000${point.node}`);
      // an export lists only where executions rest: a point with none is not asked
      if (earlier.resting.length > 0 && count === undefined) return [];
      const problems = restingProblems(earlier.snapshot, candidate.snapshot, point).map((one) => ({
        code: one.code,
        message: one.message,
      }));
      return [
        {
          ...point,
          ...(count === undefined ? {} : { resting: count }),
          isContinuable: problems.length === 0,
          problems,
        },
      ];
    });
  });
}
