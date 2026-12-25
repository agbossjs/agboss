import { HealthStatus } from "@agboss/core";
import {
  inspectedDatabaseOf,
  policiesWithoutSecretOf,
  SHORTEST_SECRET,
  shortSecretsOf,
  withApplicationEnv,
} from "@agboss/core/internal";
import { environmentProblems } from "./cli/check-environment.js";
import { assembleApplication, loadCliApplication } from "./cli/cli-application.js";
import type { CommandContext, CommandHandler } from "./cli/context.js";
import { found, type Finding, type Level } from "./cli/doctor-finding.js";
import { stateFindings } from "./cli/doctor-state.js";
import { CliError } from "./cli/errors.js";
import { waitingVariants } from "./doctor-experiments.js";
import { reasonOf } from "./operator/redact.js";
import { openLocalOperatorSurface } from "./operator/local-surface.js";
import { refuseRemote } from "./operator/remote-options.js";

/**
 * `agboss doctor` (#1624): the preflight a person or a coding agent runs before the application does — the variables
 * it reads (`env()`, `secret()`: named, never valued), whether its PII policies have a secret, the permissions of the CLI's own state file, the schema of its
 * database against this build's, and the readiness of its stores and model providers — in one report. Exit 0 when
 * nothing fails, 4 (`doctor.unhealthy`) when something does.
 */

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
  const shortWarnings = shortSecretsOf(assembled, context.io.env).map((short) =>
    found(
      "environment",
      "warn",
      `[environment.short-secret-unscrubbed] ${short.field} (${short.variable}) is shorter than ${String(SHORTEST_SECRET)} characters and will not be scrubbed from echoed provider responses`,
      {
        code: "environment.short-secret-unscrubbed",
        fix: `use a secret of at least ${String(SHORTEST_SECRET)} characters`,
      },
    ),
  );
  if (problems.length === 0 && shortWarnings.length === 0)
    return [found("environment", "ok", "every variable the application reads is set and valid")];
  return [
    ...problems.map((problem) =>
      found("environment", "fail", problem.message, {
        code: problem.code,
        fix: "set it in the environment or the project's .env",
      }),
    ),
    ...shortWarnings,
  ];
}

/** What the application's PII policies do without a secret: nothing to repair, but good to know before a thread is resumed. */
async function piiSecret(context: CommandContext): Promise<readonly Finding[]> {
  const loaded = await loadCliApplication(context);
  const assembled = await assembleApplication(context, loaded, undefined, { withoutSecrets: true });
  const policies = policiesWithoutSecretOf(assembled, context.io.env);
  if (policies.length === 0) return [];
  return [
    found(
      "pii-secret",
      "info",
      `no PII secret for ${policies.join(", ")}: the surrogate of an object's key that holds a value is the same within one execution only`,
      {
        fix: "name @DatabaseStorage({ piiSecret }) and set its variable to keep it across a thread",
      },
    ),
  ];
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
      .concat(
        await attempted("experiments", () => waitingVariants(surface.experiments, Date.now())),
        retention,
      );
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
    ...(isBootable ? await attempted("pii-secret", () => piiSecret(context)) : []),
    ...(await attempted("cli-state", () => stateFindings(context))),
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
