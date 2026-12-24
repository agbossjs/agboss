import type { AnyTenantApp, ExecutionRole } from "@agboss/core";
import { builtApplicationOf } from "@agboss/core/internal";
import { loadCliApplication } from "./cli-application.js";
import { cliStateOf } from "./cli-sqlite.js";
import { textOption, type CommandContext } from "./context.js";

/** An instance `agboss dev --role` runs: closed when the command stops. */
export interface DevInstance {
  readonly app: Pick<AnyTenantApp, "role">;
  readonly close: () => Promise<void>;
}

/**
 * The application built as an instance with `role` (#1614), on the stores `agboss run` uses — `.agboss/cli.sqlite` for a default
 * in-memory application unless `--ephemeral` —, so a worker claims what `agboss run --enqueue` queued there. It stays up until
 * `close`; the stop signal of the command closes it with the watch.
 */
export async function startedInstance(
  context: CommandContext,
  role: ExecutionRole,
): Promise<DevInstance> {
  const { application } = await loadCliApplication(context);
  const state = cliStateOf(context);
  const built = await builtApplicationOf(
    application,
    { profile: textOption(context.values, "profile"), processEnv: context.io.env, role },
    {
      registersBuild: true,
      ...(state === undefined
        ? {}
        : { cliSqlitePath: state.path, cliSqlitePrepare: state.prepare }),
    },
  );
  return {
    app: built.app,
    close: async () => {
      await built.app.close();
      state?.release();
    },
  };
}
