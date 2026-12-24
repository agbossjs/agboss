import type { StartedBuild } from "../manifest/build-status.js";
import type { ExecutionBuildStamp } from "../run/build-stamp.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { AppDeps } from "./app-deps.js";
import type { OwnBuild } from "./own-build.js";

/** What a workflow's deps take of the build and of the application's assembled providers (#1465). */

/** What a workflow's deps keep of the build: its checked manifest (#1461) and the instance's build stamped on the executions it starts (#1465). */
export const buildDepsOf = (parts: {
  readonly build?: StartedBuild | undefined;
  readonly ownBuild?: OwnBuild | undefined;
}): { readonly build?: StartedBuild; readonly buildStamp?: ExecutionBuildStamp } => ({
  ...(parts.build === undefined ? {} : { build: parts.build }),
  ...(parts.ownBuild === undefined ? {} : { buildStamp: parts.ownBuild }),
});

/** What of the application's providers is in `configHash`: transport providers (#385), its own file redactor and transcriber (#1269); and its reply interpreters' instructions (#1347c). */
export const hashedProvidersOf = (
  bundle: AssembledWorkflow,
): Pick<
  AppDeps,
  "modelProviders" | "ownFileRedactor" | "ownFileTranscriber" | "replyInterpreters" | "rerankers"
> => ({
  modelProviders: bundle.modelProviders,
  replyInterpreters: bundle.replyInterpreters,
  rerankers: bundle.rerankers,
  ownFileRedactor: bundle.ownFileRedactor,
  ownFileTranscriber: bundle.ownFileTranscriber,
});
