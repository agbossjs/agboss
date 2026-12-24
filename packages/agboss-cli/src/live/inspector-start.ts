import { openExecutionStream } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import { textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { openLocalOperatorSurface } from "../operator/local-surface.js";
import { startInspector, type Inspector } from "./inspector.js";

/** The inspector's default port. */
const DEFAULT_PORT = 4318;

/** `--port N`: a whole number, 0 (a free port) to 65535, 4318 when not given. */
export function portOf(context: CommandContext, command: string): number {
  const given = textOption(context.values, "port");
  if (given === undefined) return DEFAULT_PORT;
  if (/^\d{1,5}$/u.test(given) && Number(given) <= 65_535) return Number(given);
  throw usageError(command, "usage.option-value", `--port must be 0–65535, got "${given}"`);
}

/**
 * Starts the live inspector over the application's own stream store (#1613) and says where it is — its token, printed here
 * once and on stderr — the way every local UI of the CLI does. The caller closes it, with the store.
 */
export async function startedInspector(
  context: CommandContext,
  command: string,
  portOverride?: number,
): Promise<Inspector & { readonly close: () => Promise<void> }> {
  const port = portOverride ?? portOf(context, command);
  const { application } = await loadCliApplication(context);
  const opened = await openExecutionStream(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
    command: `agboss ${command}`,
  });
  if (!opened.isRecorded)
    context.warn(
      `${opened.application} does not record execution streams: set @Application({ retention: { executionStream } }) for the inspector to have anything to follow`,
    );
  // the picker lists the kept executions as `agboss executions list` does: read-only, no build registered
  const surface = await openLocalOperatorSurface(context, { registersBuild: false });
  const inspector = await startInspector(opened, {
    port,
    list: (query) =>
      surface.listExecutions(query).catch((error: unknown) => {
        // an application may record its streams and keep no records: the picker is empty, a stream is still opened by its id
        if (error instanceof CliError && error.code === "records.not-kept") return { items: [] };
        throw error;
      }),
  });
  context.io.stderr.write(
    `inspector: ${inspector.url}   (the token is in the URL; Ctrl+C to stop)\n`,
  );
  return {
    ...inspector,
    close: async () => {
      await inspector.close();
      await surface.close();
      await opened.close();
    },
  };
}
