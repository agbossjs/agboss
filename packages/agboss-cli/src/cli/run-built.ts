import type { ExecutionRole } from "@agboss/core";
import { builtApplicationOf } from "@agboss/core/internal";
import { cliStateOf } from "./cli-sqlite.js";
import { textOption, type CommandContext } from "./context.js";
import type { RunPlan } from "./run-execute.js";

/** The application of the plan, built on the CLI's own state file unless `--ephemeral`; `verifyState` checks it. */
export async function builtForPlan(
  context: CommandContext,
  plan: RunPlan,
  role?: ExecutionRole,
): Promise<{
  readonly built: Awaited<ReturnType<typeof builtApplicationOf>>;
  readonly verifyState: () => void;
  readonly releaseState: () => void;
}> {
  const state = cliStateOf(context);
  const built = await builtApplicationOf(
    plan.application,
    {
      profile: textOption(context.values, "profile"),
      processEnv: context.io.env,
      ...(role === undefined ? {} : { role }),
    },
    {
      registersBuild: true,
      ...(state === undefined
        ? {}
        : { cliSqlitePath: state.path, cliSqlitePrepare: state.prepare }),
    },
  );
  const verifyState = state?.verify ?? ((): void => undefined);
  const releaseState = state?.release ?? ((): void => undefined);
  try {
    verifyState();
  } catch (error) {
    await built.app.close();
    releaseState();
    throw error;
  }
  return { built, verifyState, releaseState };
}
