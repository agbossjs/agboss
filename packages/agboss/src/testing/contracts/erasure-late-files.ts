import { LATE_WRITERS, type LateWriter } from "./erasure-late.js";
import { LEASE_LATE_WRITERS } from "./erasure-late-leases.js";
import { STREAM_LATE_WRITERS } from "./erasure-late-stream.js";
import { EXPERIMENT_LATE_WRITERS } from "./erasure-plant-experiments.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { fileOf } from "./file-contract-support.js";

/**
 * The write of a file (#1400) that a frozen writer sends after its tree was erased: a file store that keeps its
 * rows in a database (`ErasureContractTarget.fencesLateFiles`) refuses it with the tree's terminal erasure fence, or
 * drops it — whatever it does, no byte or name of it is in a raw row. The file stores of one host and of a bucket
 * keep no such fence (an object an uploader still PUTs after an erasure is out of reach, as their reports say), and do
 * not set the flag.
 */
export const FILE_LATE_WRITERS: readonly LateWriter[] = [
  {
    name: "a file of the tree (a2aFiles.save)",
    run: (w) =>
      w.stores.a2aFiles?.save(
        fileOf({
          tenantId: w.subject.tenantId,
          ownerId: w.subject.rootExecutionId,
          fileId: `${w.subject.rootExecutionId}.late`,
          filename: `${w.ledger.of(w.subject, "a2aFiles.filename")}.pdf`,
          text: w.ledger.of(w.subject, "a2aFiles.late"),
        }),
      ) ?? Promise.resolve(),
  },
];

/** Every frozen writer the contract sends for `target`: the file's only when its file store fences an erased tree. */
export const lateWritersOf = (target: ErasureContractTarget): readonly LateWriter[] => [
  ...LATE_WRITERS,
  ...LEASE_LATE_WRITERS,
  ...STREAM_LATE_WRITERS,
  ...EXPERIMENT_LATE_WRITERS,
  ...(target.fencesLateFiles === true ? FILE_LATE_WRITERS : []),
];
