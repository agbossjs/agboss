/** What the stores keep for a fork (#1621): the rows and proofs their contracts name, and the refusal of a source that is gone. */
export { ForkSourceGoneError } from "../core/erasure-errors.js";
export type {
  ExecutionForkedRecord,
  LeaseAuditEventBase,
  UnrecognisedAuditEventRecord,
  ExecutionGraphProof,
  ExecutionNodeProof,
} from "../index.js";
