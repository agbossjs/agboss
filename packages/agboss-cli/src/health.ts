import { HealthStatus } from "@agboss/core";
import { flagOption, textOption, type CommandHandler } from "./cli/context.js";
import { CliError } from "./cli/errors.js";
import { openLocalOperatorSurface } from "./operator/local-surface.js";

/**
 * `agboss health [--probe readiness|liveness] [--fail-on-degraded]` (#1624): the application booted as an
 * operator's read — no build registered in the store (`registersBuild: false`, #1465) — and its `checkReadiness()`
 * (default) or `checkLiveness()` told. Exit 0 for `Healthy` and `Degraded`, 4 (`health.unhealthy`) for `Unhealthy`,
 * and for `Degraded` too with `--fail-on-degraded`.
 */

export const handle: CommandHandler = async (context) => {
  const probe = textOption(context.values, "probe") === "liveness" ? "liveness" : "readiness";
  const failOnDegraded = flagOption(context.values, "fail-on-degraded");
  const surface = await openLocalOperatorSurface(context, { registersBuild: false });
  try {
    const report = await surface.checkHealth(probe);
    context.say(`${probe}: ${report.status}${report.isBusy ? " (busy)" : ""}`);
    for (const component of report.components)
      context.say(
        `  ${component.status}  ${component.kind}  ${component.name}${component.reason === undefined ? "" : `: ${component.reason}`}`,
      );
    const isFailing =
      report.status === HealthStatus.Unhealthy ||
      (failOnDegraded && report.status === HealthStatus.Degraded);
    if (!isFailing) return { result: report };
    return {
      result: report,
      failure: new CliError(
        "conflict",
        "health.unhealthy",
        `the application is ${report.status} (${probe}): ${report.components
          .filter((one) => one.status !== HealthStatus.Healthy)
          .map((one) => `${one.name}${one.reason === undefined ? "" : ` — ${one.reason}`}`)
          .join("; ")}`,
      ),
    };
  } finally {
    await surface.close();
  }
};
