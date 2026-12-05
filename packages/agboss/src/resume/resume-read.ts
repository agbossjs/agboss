import { z } from "zod";
import { SNAPSHOT_FORMAT_VERSION, snapshotHashOf, type ResumeSnapshot } from "./resume-snapshot.js";

/**
 * Reads the resume snapshots a file holds (#1465, ADR-0043): the output of `agboss describe --json` (one snapshot, no
 * counts) or of `agboss snapshots export` (every live snapshot of a store, each with the number of executions resting
 * at each point). Only the structure the relation needs is checked: a file is the data of an earlier build, read from
 * disk, and a shape it does not have is the reason, never a guess.
 */

/** One snapshot of a file, its hash recomputed, and how many executions rest at each `workflow › node`. */
export interface ReadSnapshot {
  readonly snapshot: ResumeSnapshot;
  readonly snapshotHash: string;
  /** `workflow` and `node` to the number of executions resting there; empty for a `describe --json` file. */
  readonly resting: readonly {
    readonly workflow: string;
    readonly node: string;
    readonly count: number;
  }[];
}

/** What a file said. */
export type ResumeReading =
  | { readonly kind: "snapshots"; readonly snapshots: readonly ReadSnapshot[] }
  | { readonly kind: "none" }
  | { readonly kind: "invalid"; readonly reason: string; readonly isNewer?: true };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Why a snapshot is none: a text, or the reason with whether it is a newer format. */
export type Unreadable = string | { readonly reason: string; readonly isNewer: true };

/** The structure the relation reads, checked by `snapshotFromJson` and typed here. */
const SNAPSHOT = z.custom<ResumeSnapshot>();

/** Whether a reading of a snapshot is the reason it is none. */
export const isUnreadable = (read: ResumeSnapshot | Unreadable): read is Unreadable =>
  typeof read === "string" || "reason" in read;

/** A snapshot as the structure the relation reads, or why it is none. */
export function snapshotFromJson(value: unknown): ResumeSnapshot | Unreadable {
  if (!isRecord(value) || !isRecord(value.workflows) || typeof value.application !== "string")
    return "not a resume snapshot (no application and workflows)";
  const format = value.snapshotFormatVersion;
  if (typeof format !== "number") return "not a resume snapshot (no snapshotFormatVersion)";
  if (format > SNAPSHOT_FORMAT_VERSION)
    return {
      reason: `snapshot format ${String(format)} is newer than this build reads (${String(SNAPSHOT_FORMAT_VERSION)}): check with a newer agboss`,
      isNewer: true,
    };
  const flows = Object.values(value.workflows);
  if (!flows.every((flow) => isRecord(flow) && isRecord(flow.nodes) && Array.isArray(flow.edges)))
    return "a workflow of the snapshot has no nodes and edges";
  return SNAPSHOT.parse(value);
}

/** The reading of a snapshot that is none. */
function invalidOf(read: Unreadable): ResumeReading {
  return typeof read === "string"
    ? { kind: "invalid", reason: read }
    : { kind: "invalid", reason: read.reason, isNewer: true };
}

/** The counts of an export entry: every `{ workflow, node, count }`. */
function countsOf(value: unknown): ReadSnapshot["resting"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) =>
    isRecord(entry) &&
    typeof entry.workflow === "string" &&
    typeof entry.node === "string" &&
    typeof entry.count === "number"
      ? [{ workflow: entry.workflow, node: entry.node, count: entry.count }]
      : [],
  );
}

/** One `describe --json` file's snapshot: the application's name and each workflow's contracts. */
function describedSnapshotOf(result: Readonly<Record<string, unknown>>): ResumeReading {
  const { application, workflows, snapshotFormatVersion } = result;
  if (
    typeof snapshotFormatVersion !== "number" ||
    !isRecord(application) ||
    !Array.isArray(workflows)
  )
    return { kind: "none" };
  const flows = Object.fromEntries(
    workflows.flatMap((workflow: unknown) =>
      isRecord(workflow) && typeof workflow.name === "string" && isRecord(workflow.resumeContracts)
        ? [[workflow.name, workflow.resumeContracts] as const]
        : [],
    ),
  );
  const read = snapshotFromJson({
    snapshotFormatVersion,
    application: application.name,
    workflows: flows,
  });
  if (isUnreadable(read)) return invalidOf(read);
  return {
    kind: "snapshots",
    snapshots: [{ snapshot: read, snapshotHash: snapshotHashOf(read), resting: [] }],
  };
}

/** An export file's snapshots, each with its counts. */
function exportedSnapshotsOf(snapshots: readonly unknown[]): ResumeReading {
  const found: ReadSnapshot[] = [];
  for (const entry of snapshots) {
    const read = snapshotFromJson(isRecord(entry) ? entry.snapshot : undefined);
    if (isUnreadable(read)) return invalidOf(read);
    found.push({
      snapshot: read,
      snapshotHash: snapshotHashOf(read),
      resting: countsOf(isRecord(entry) ? entry.resting : undefined),
    });
  }
  return { kind: "snapshots", snapshots: found };
}

/** The resume snapshots a file's text holds; `none` for JSON that carries none (a 0.1.1 describe, another command's output). */
export function readResumeSnapshots(text: string): ResumeReading {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON: `json` stays undefined, the file carries none below */
  }
  if (!isRecord(json) || !isRecord(json.result)) return { kind: "none" };
  const { result } = json;
  if (Array.isArray(result.snapshots)) return exportedSnapshotsOf(result.snapshots);
  return describedSnapshotOf(result);
}
