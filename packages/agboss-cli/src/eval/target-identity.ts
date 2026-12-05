import type { Class } from "@agboss/core";
import {
  checkEvalSuite,
  loadEvalSuites,
  targetIdentityOf,
  type FoundEvalSuite,
  type TargetIdentity,
} from "@agboss/core/internal";
import { assembleApplication, type CliApplication } from "../cli/cli-application.js";
import { loadOptions, textOption, type CommandContext } from "../cli/context.js";
import type { SurfaceWork } from "./suite-surfaces-cli.js";

/**
 * The identity of the node a suite of one node runs (`BaselineRuntime.targetDigest`, #863 decision 145), read from the
 * application as the profile resolves it with no secret (`withoutSecrets`: nothing is called, no endpoint is read) and
 * from the analyzer's source digests. `undefined` for a workflow suite.
 */
export async function targetIdentityOfFound(
  context: CommandContext,
  loaded: CliApplication,
  how: {
    readonly sourceDigestOf?: ((cls: Class) => string | undefined) | undefined;
    readonly closureOf: (cls: Class) => "complete" | "incomplete" | "unknown";
  },
  found: FoundEvalSuite,
  work: SurfaceWork,
): Promise<TargetIdentity | undefined> {
  const meta = checkEvalSuite(loaded.application, found.suite);
  if (meta.target === undefined) return undefined;
  work.assembled ??= await assembleApplication(
    context,
    loaded,
    textOption(context.values, "profile"),
    { withoutSecrets: true },
  );
  return targetIdentityOf(
    {
      assembled: work.assembled,
      sourceDigestOf: (cls) => how.sourceDigestOf?.(cls),
      closureOf: how.closureOf,
    },
    meta,
  );
}

/**
 * The identity of a suite's target by the suite's name, read on demand and for the suites that ask only (a baseline's save and
 * the attribution of a failed case): the suites are loaded once and the application is assembled once, for them all.
 */
export function targetIdentityReaderOf(
  context: CommandContext,
  loaded: CliApplication,
  how: Parameters<typeof targetIdentityOfFound>[2],
): (suite: string) => Promise<TargetIdentity | undefined> {
  const work: SurfaceWork = {};
  return async (suite) => {
    const found = (await loadEvalSuites(loaded.application, loadOptions(context))).find(
      (one) => one.name === suite,
    );
    return found === undefined
      ? undefined
      : targetIdentityOfFound(context, loaded, how, found, work);
  };
}
