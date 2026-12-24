/**
 * What the CLI takes of the testing code: the check of the cassettes (#395), and what `agboss test <workflow> --fuzz |
 * --chaos` runs on a workflow with no test (#1625) — the path fuzzer and the crash-recovery check of
 * `@agboss/core/testing`, loaded on the call, so no other command pays for them.
 */
import { lazyLoad } from "./infrastructure/clock.js";
import type { WorkflowProofs } from "./testing/workflow-proofs.js";

export {
  cassetteFilesUnder,
  checkCassettes,
  type CassetteCheck,
  type StaleCassette,
} from "./testing/vcr-check.js";
export type {
  WorkflowFuzzRun,
  WorkflowNamed,
  WorkflowProofs,
  WorkflowRecoveryRun,
} from "./testing/workflow-proofs.js";

/** Loads TypeScript modules in this process from now on; its compiler starts with the first one. */
export { registerTypeScript } from "./loader/typescript.js";

export const workflowProofs = async (): Promise<WorkflowProofs> =>
  (await lazyLoad(import("./testing/workflow-proofs.js"))).proofs;
