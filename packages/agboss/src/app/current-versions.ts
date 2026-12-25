import type { ResumeVersions } from "../run/resume-guard.js";
import { executionVersions } from "../run/versions.js";
import type { AppDeps } from "./app-deps.js";

/** What this instance runs, as the versions of a paused or an interrupted execution are compared with it (`resume-guard.ts`). */
export const currentVersionsOf = (deps: AppDeps): ResumeVersions => ({
  workflowVersion: deps.config.version,
  configHash: executionVersions(deps).configHash,
});
