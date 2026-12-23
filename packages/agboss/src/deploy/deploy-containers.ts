import { DEPLOY_PORT, DeploySeverity, type DeployProbe } from "./deploy-model.js";
import { at, textAt, type Reading } from "./deploy-read.js";
import type { Parsed } from "./manifest-read.js";

const APP_CONTAINER = "app";
const PORT_LISTS = ["ports", "portMappings"] as const;
const PROBE_FIELDS = ["livenessProbe", "readinessProbe", "healthCheck"] as const;

const nameOf = (container: Parsed): string => textAt(container, "name") ?? "(unnamed)";

const listensForTheApp = (container: Parsed): boolean =>
  PORT_LISTS.some((field) => {
    const ports = at(container, field);
    return Array.isArray(ports) && ports.some((port) => at(port, "containerPort") === DEPLOY_PORT);
  });

const isProbed = (container: Parsed): boolean =>
  PROBE_FIELDS.some((field) => at(container, field) !== undefined);

/**
 * The application's container among those of a workload: the only one, the one named `app`, the one on the adapter's
 * port, or the only one with a probe. The others are said to be unchecked; when none of it tells which, that is an error.
 */
export function appContainerOf(
  workload: string,
  containers: readonly Parsed[],
  reading: Reading,
): Parsed | undefined {
  const [first] = containers;
  if (first === undefined) {
    reading.unreadable(workload, "has no container");
    return undefined;
  }
  if (containers.length === 1) return first;
  const only = (matches: (one: Parsed) => boolean): Parsed | undefined => {
    const found = containers.filter(matches);
    return found.length === 1 ? found[0] : undefined;
  };
  const app =
    only((one) => textAt(one, "name") === APP_CONTAINER) ??
    only(listensForTheApp) ??
    only(isProbed);
  if (app === undefined) {
    reading.unreadable(
      `the containers of ${workload}`,
      `(${containers.map(nameOf).join(", ")}) do not say which is the application: name it "${APP_CONTAINER}"`,
    );
    return first;
  }
  const others = containers.filter((one) => one !== app).map(nameOf);
  reading.note(
    "deploy.workload-not-checked",
    DeploySeverity.Warning,
    `${workload}: ${nameOf(app)} is checked as the application, ${others.join(", ")} not`,
  );
  return app;
}

const UNIT_SECONDS: Readonly<Record<string, number>> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };
const SLEEP = /^(?:(?:\S*\/)?(?:ba|da)?sh -c )?(?:\S*\/)?sleep (\d+(?:\.\d+)?)([smhd]?)$/;

/** The seconds a `preStop` hook takes: the native `sleep`, or an `exec` that is one `sleep`. Any other cannot be timed, and is said. */
export function preStopSecondsOf(workload: string, container: Parsed, reading: Reading): number {
  const hook = at(container, "lifecycle", "preStop");
  if (hook === undefined || hook === null) return 0;
  if (at(hook, "sleep") !== undefined) return reading.count(hook, "sleep", "seconds") ?? 0;
  const slept = SLEEP.exec(reading.words(hook, "exec", "command").join(" ").trim());
  if (slept !== null) return Math.ceil(Number(slept[1]) * (UNIT_SECONDS[slept[2] ?? ""] ?? 1));
  reading.note(
    "deploy.pre-stop-not-timed",
    DeploySeverity.Warning,
    `${workload} has a preStop hook that is not one sleep: its time is not counted in the grace period it needs`,
  );
  return 0;
}

/** The platform's timers of a probe that names none. */
const PROBE_DEFAULTS = { period: 10, timeout: 1, threshold: 3 };

/** A Kubernetes or Cloud Run probe: `httpGet` with its timers (the platform defaults where a manifest says none). */
export function probeOf(
  container: Parsed,
  field: string,
  reading: Reading,
): DeployProbe | undefined {
  const probe = at(container, field);
  if (probe === undefined || probe === null) return undefined;
  return {
    path: reading.text(probe, "httpGet", "path"),
    periodSeconds: reading.count(probe, "periodSeconds") ?? PROBE_DEFAULTS.period,
    timeoutSeconds: reading.count(probe, "timeoutSeconds") ?? PROBE_DEFAULTS.timeout,
    failureThreshold: reading.count(probe, "failureThreshold") ?? PROBE_DEFAULTS.threshold,
  };
}
