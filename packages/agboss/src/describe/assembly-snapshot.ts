import { resumeSnapshotOf } from "../resume/resume-contracts.js";
import { snapshotHashOf } from "../resume/resume-snapshot.js";
import type { AssembledApplication } from "../application/assemble.js";
import { describedDataOf } from "./describe-data.js";

/**
 * The digest of an assembly's resume snapshot (#1550): what its executions are stamped with as their
 * `snapshotHash`, read from the source alone — `agboss check --stats` and `describe --stats` tell by it
 * whether a stats file is of the build they describe.
 */
export function assemblySnapshotHashOf(assembled: AssembledApplication): string {
  const described = describedDataOf(assembled, "base");
  return snapshotHashOf(resumeSnapshotOf(assembled.name, described.workflows));
}
