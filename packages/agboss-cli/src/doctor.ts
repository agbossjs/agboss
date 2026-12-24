import { lstatSync } from "node:fs";
import { join } from "node:path";
import { HealthStatus } from "@agboss/core";
import { inspectedDatabaseOf, withApplicationEnv } from "@agboss/core/internal";
import { environmentProblems } from "./cli/check-environment.js";
import { assembleApplication, loadCliApplication } from "./cli/cli-application.js";
import { CLI_SQLITE_FILENAME, CLI_STATE_FOLDER, cliStateRootOf } from "./cli/cli-sqlite.js";
import type { CommandContext, CommandHandler } from "./cli/context.js";
import { CliError } from "./cli/errors.js";
import { reasonOf } from "./operator/redact.js";
import { openLocalOperatorSurface } from "./operator/local-surface.js";
import { refuseRemote } from "./operator/remote-options.js";

/**
 * `agboss doctor` (#1624): the preflight a person or a coding agent runs before the application does — the variables
 * it reads (`env()`, `secret()`: named, never valued), the permissions of the CLI's own state file, the schema of its
 * database against this build's, and the readiness of its stores and model providers — in one report. Exit 0 when
 * nothing fails, 4 (`doctor.unhealthy`) when something does.
 */

type Level = "ok" | "warn" | "fail";

/** One finding of the report: what was checked, how it went, and what to do. */
interface Finding {
  readonly check: string;
  readonly level: Level;
  readonly message: string;
  readonly code?: string;
  readonly fix?: string;
}

const found = (
  check: string,
  level: Level,
  message: string,
  rest: Partial<Finding> = {},
): Finding => ({
  check,
  level,
  message,
  ...rest,
});

/** The variables the application reads: a missing or malformed one is named with its rule, never its value. */
async function variables(context: CommandContext): Promise<readonly Finding[]> {
  const loaded = await loadCliApplication(context);
  const assembled = await assembleApplication(context, loaded, undefined, { withoutSecrets: true });
  const problems = await environmentProblems({
    file: loaded.path.file,
    assembled,
    env: context.io.env,
    needsSecrets: true,
  });
  if (problems.length === 0)
    return [found("environment", "ok", "every variable the application reads is set and valid")];
  return problems.map((problem) =>
    found("environment", "fail", problem.message, {
      code: problem.code,
      fix: "set it in the environment or the project's .env",
    }),
  );
}

/** The CLI's own state file: not a link, owned by the user, closed to others. */
function state(context: CommandContext): readonly Finding[] {
  const root = cliStateRootOf(context.io.cwd, context.io.env.HOME);
  const file = join(root, CLI_STATE_FOLDER, CLI_SQLITE_FILENAME);
  const shownFile = `${CLI_STATE_FOLDER}/${CLI_SQLITE_FILENAME}`;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined)
    return [found("cli-state", "ok", `${shownFile} is not made yet: nothing to protect`)];
  if (stat.isSymbolicLink() || !stat.isFile())
    return [
      found(
        "cli-state",
        "fail",
        `${shownFile} is a link or not a regular file: the CLI refuses it`,
        {
          code: "run.state-link",
          fix: "remove it, or pass --ephemeral",
        },
      ),
    ];
  // a file group- or world-accessible holds the pauses' ids, which answer them
  if ((stat.mode & 0o077) !== 0)
    return [
      found(
        "cli-state",
        "fail",
        `${shownFile} is readable by others (mode ${(stat.mode & 0o777).toString(8)})`,
        {
          code: "run.state-unsafe",
          fix: `chmod 600 ${shownFile}`,
        },
      ),
    ];
  return [found("cli-state", "ok", `${shownFile} is private to its owner`)];
}

/** The schema of the database against this build's, and the leases that live on it. */
async function schema(context: CommandContext): Promise<readonly Finding[]> {
  const loaded = await loadCliApplication(context);
  const assembled = await assembleApplication(context, loaded, undefined, { withoutSecrets: true });
  const unreachable = (error: unknown): never => {
    throw new CliError(
      "conflict",
      "store.unreachable",
      `the database cannot be reached (${reasonOf(error)}): check its settings and that it is up`,
    );
  };
  // the environment an instance reads (#1619): a cloud store that gives no secret is that finding, not a database's
  const report = await withApplicationEnv(
    assembled,
    { processEnv: context.io.env, reads: "database" },
    (env) => inspectedDatabaseOf(assembled.storage, env).catch(unreachable),
  );
  if (report === undefined)
    return [found("database", "ok", "the database driver reports no schema")];
  const lines = `${report.backend} ${report.target}: schema ${String(report.appliedVersion)} of ${String(report.expectedVersion)} (${report.rollout}), ${String(report.liveLeases)} live leases`;
  if (report.rollout === "current") return [found("database", "ok", lines)];
  const level: Level =
    report.rollout === "online-safe" || report.rollout === "uninitialized" ? "warn" : "fail";
  return [
    found("database", level, lines, {
      code: `db.${report.rollout}`,
      fix: "agboss db check --json",
    }),
  ];
}

/** Whether the GC of ended trees' fence rows can run (#1689): every store an erasure reaches answers `holdsDataOf`. */
function fenceGc(blockers: readonly string[]): Finding {
  if (blockers.length === 0)
    return found(
      "retention",
      "ok",
      "every store says whether it holds an ended tree's data: fence rows are collected",
    );
  return found(
    "retention",
    "warn",
    `the fence rows of ended trees are never collected: ${blockers.join(", ")} has no holdsDataOf`,
    {
      code: "retention.fence-gc-blocked-by-store",
      fix: "give the store a holdsDataOf(tree) (Wiki → Your-own-store), or upgrade its package",
    },
  );
}

/** The readiness of the application booted as an operator's read, and whether its fence rows are collected. */
async function readiness(context: CommandContext): Promise<readonly Finding[]> {
  const surface = await openLocalOperatorSurface(context, { registersBuild: false });
  try {
    const report = await surface.checkHealth("readiness");
    const retention =
      surface.fenceGcBlockers === undefined ? [] : [fenceGc(surface.fenceGcBlockers())];
    return report.components
      .filter((component) => component.status !== HealthStatus.Healthy)
      .map((component) =>
        found(
          "readiness",
          component.status === HealthStatus.Unhealthy ? "fail" : "warn",
          `${component.kind} ${component.name}: ${component.status}${component.reason === undefined ? "" : ` — ${component.reason}`}`,
        ),
      )
      .concat(
        report.status === HealthStatus.Healthy
          ? [found("readiness", "ok", "every store and model provider answers")]
          : [],
      )
      .concat(retention);
  } finally {
    await surface.close();
  }
}

/** A check that cannot run says so as a finding, never as the end of the report. */
async function attempted(
  check: string,
  run: () => Promise<readonly Finding[]> | readonly Finding[],
): Promise<readonly Finding[]> {
  try {
    return await run();
  } catch (error) {
    const code = error instanceof CliError ? error.code : undefined;
    return [
      found(
        check,
        "fail",
        // only the CLI's own words: a driver's message can carry a connection URL with its password
        error instanceof CliError
          ? (error.message.split("\n")[0] ?? "failed")
          : `the check failed (${reasonOf(error)})`,
        code === undefined ? {} : { code },
      ),
    ];
  }
}

export const handle: CommandHandler = async (context) => {
  refuseRemote(context);
  const environment = await attempted("environment", () => variables(context));
  // booting the application needs its variables: with one missing, the checks that start it say so instead
  const isBootable = environment.every((one) => one.level !== "fail");
  const findings = [
    ...environment,
    ...(await attempted("cli-state", () => state(context))),
    ...(await attempted("database", () => schema(context))),
    ...(isBootable
      ? await attempted("readiness", () => readiness(context))
      : [found("readiness", "warn", "not run: a variable above is missing")]),
  ];
  for (const finding of findings)
    context.say(`${finding.level.padEnd(4)} ${finding.check}: ${finding.message}`);
  const failed = findings.filter((one) => one.level === "fail");
  const result = { ok: failed.length === 0, checks: findings };
  if (failed.length === 0) return { result };
  return {
    result,
    failure: new CliError(
      "conflict",
      "doctor.unhealthy",
      `${String(failed.length)} check(s) failed: ${failed.map((one) => one.check).join(", ")}`,
      { hint: "each finding names what to do" },
    ),
  };
};
