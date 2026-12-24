import type { BuildActivation, LiveSnapshotsExport } from "@agboss/core";
import { builtApplicationOf } from "@agboss/core/internal";
import { commandLineOf } from "./cli/command-line.js";
import { loadCliApplication } from "./cli/cli-application.js";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";
import { openControlApp, type ControlApp } from "./operator/control-app.js";
import { remotePartsOf } from "./operator/remote-options.js";

/**
 * `agboss snapshots export | activate` (#1465, ADR-0043): the application started as `agboss run` starts it — but
 * registering no build, so the checkout the command runs from takes no rank — its `app.exportLiveSnapshots` or
 * `app.activateBuild` called, the app closed. An activation needs `--dry-run` (nothing changes) or `--yes`: never a
 * prompt an agent or a pipe cannot answer.
 */

const COMMAND = "snapshots";

const exportLines = (context: CommandContext, exported: LiveSnapshotsExport): void => {
  context.say(`snapshots of ${exported.application}: ${String(exported.snapshots.length)}`);
  for (const one of exported.snapshots) {
    context.say(`  ${one.snapshotHash.slice(0, 12)}`);
    for (const build of one.builds)
      context.say(
        `    build ${build.buildId}  rank ${String(build.buildSequence)}${build.isLive ? "  alive" : ""}`,
      );
    for (const point of one.resting)
      context.say(`    ${String(point.count)} resting at ${point.workflow} › ${point.node}`);
  }
};

/** A change is a dry run, or confirmed (`--yes`); never an unconfirmed one where nobody can answer. */
function assertConfirmed(context: CommandContext, buildId: string): void {
  if (flagOption(context.values, "dry-run") || flagOption(context.values, "yes")) return;
  throw usageError(
    COMMAND,
    "usage.confirmation-required",
    `agboss snapshots activate changes the rank of build ${buildId}: add --dry-run to see it, or --yes to change it${context.io.stdinIsTTY === true ? "" : " (stdin is not a terminal: nothing is asked)"}`,
    {
      hint: "run it with --dry-run first, then with --yes once the build is the one meant",
      nextCommand: commandLineOf("snapshots activate", [
        ["build", buildId],
        ...remotePartsOf(context),
        ["dry-run", true],
      ]),
    },
  );
}

const activationLine = (activation: BuildActivation): string =>
  `${activation.dryRun ? "would activate" : "activated"} build ${activation.buildId}: rank ${String(activation.previousSequence)} → ${String(activation.buildSequence)}`;

/** The project's application, its checkout registered as no build. */
async function unregisteredApp(context: CommandContext): Promise<ControlApp> {
  const { application } = await loadCliApplication(context);
  const { app } = await builtApplicationOf(
    application,
    { profile: textOption(context.values, "profile"), processEnv: context.io.env },
    { registersBuild: false },
  );
  return app;
}

export const handle: CommandHandler = async (context) => {
  const [subcommand] = context.positionals;
  if (subcommand !== "export" && subcommand !== "activate")
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss snapshots export|activate …"',
    );
  const buildId = textOption(context.values, "build");
  if (subcommand === "activate") {
    if (buildId === undefined || buildId === "")
      throw usageError(
        COMMAND,
        "usage.missing-argument",
        "agboss snapshots activate needs --build <buildId>",
      );
    assertConfirmed(context, buildId);
  }
  const app = await openControlApp(context, unregisteredApp);
  try {
    return subcommand === "export"
      ? await exported(context, app)
      : await activated(context, app, buildId ?? "");
  } finally {
    await app.close();
  }
};

async function exported(context: CommandContext, app: ControlApp): Promise<CommandOutcome> {
  const result = await app.exportLiveSnapshots();
  exportLines(context, result);
  return { result };
}

async function activated(
  context: CommandContext,
  app: ControlApp,
  buildId: string,
): Promise<CommandOutcome> {
  const result = await app.activateBuild({
    buildId,
    dryRun: flagOption(context.values, "dry-run"),
  });
  if (!result.isRegistered)
    throw new CliError(
      "language",
      "snapshots.unknown-build",
      `the application never registered build ${buildId}`,
      {
        hint: "agboss snapshots export lists the builds of the store, by rank",
        nextCommand: commandLineOf("snapshots export", [...remotePartsOf(context), ["json", true]]),
      },
    );
  context.say(activationLine(result));
  return { result };
}
