import { type EraseReport } from "@agboss/core";
import { createAppWith } from "@agboss/core/internal";
import { loadCliApplication } from "./cli/cli-application.js";
import { flagOption, textOption, type CommandContext, type CommandOutcome } from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";

/** `agboss erase status|cancel <jobId>` (#1471, #1453 decision 116): an erasure request by its id, after it was made. */

const COMMAND = "erase";

/** Calls the request off; one past phase 1 is `erase.cannot-cancel` (exit 4). */
async function cancelled(
  context: CommandContext,
  app: Awaited<ReturnType<typeof createAppWith>>,
  known: EraseReport,
): Promise<CommandOutcome> {
  try {
    const report = await app.cancelErasure(known.jobId);
    context.say(`request ${known.jobId}: ${report.status}`);
    return { result: report };
  } catch (error) {
    if ((error as { code?: unknown }).code !== "erasure.cannot-cancel") throw error;
    throw new CliError(
      "conflict",
      "erase.cannot-cancel",
      `request ${known.jobId} is ${known.status}: only a request still in phase 1 (blocked) is called off`,
    );
  }
}

/** `agboss erase status|cancel <jobId>`: a request by its id. */
export async function handleJob(
  context: CommandContext,
  subcommand: "status" | "cancel",
): Promise<CommandOutcome> {
  const jobId = context.positionals[1];
  if (jobId === undefined || jobId === "")
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      `agboss erase ${subcommand} needs the job id the erasure's report carried`,
    );
  const dryRun = subcommand === "cancel" && flagOption(context.values, "dry-run");
  if (subcommand === "cancel" && !dryRun && !flagOption(context.values, "yes"))
    throw usageError(
      COMMAND,
      "usage.confirmation-required",
      `agboss erase cancel releases the block of request ${jobId}: add --dry-run to see it, or --yes`,
      { nextCommand: `agboss erase cancel ${jobId} --dry-run` },
    );
  const isRead = subcommand === "status" || dryRun;
  const { application } = await loadCliApplication(context);
  const app = await createAppWith(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
    // the status and a dry run only read: a build would sweep, claim queued executions and resume erasures, this one too
    registersBuild: !isRead,
  });
  try {
    const known = await app.erasureStatus(jobId);
    if (known === undefined)
      throw new CliError("language", "erase.unknown-job", "no erasure request has this id");
    if (isRead) {
      context.say(`request ${jobId}: ${known.status}`);
      return { result: known };
    }
    return await cancelled(context, app, known);
  } finally {
    await app.close();
  }
}
