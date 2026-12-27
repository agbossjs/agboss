import { DEPLOY_PORT, DeploySeverity, type DeployProbe } from "./deploy-model.js";
import { at, textAt, type Reading } from "./deploy-read.js";
import { mayBeGivenOurRole } from "./deploy-role.js";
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

/** The words a container runs: its command and its arguments (`entryPoint` and `command` of ECS). */
export const commandOf = (container: Parsed | undefined, reading: Reading): readonly string[] => [
  ...reading.words(container, "entryPoint"),
  ...reading.words(container, "command"),
  ...reading.words(container, "args"),
];

/** The repository of an image: its name with no tag and no digest. */
export const repositoryOf = (container: Parsed | undefined): string | undefined =>
  textAt(container, "image")
    ?.replace(/@.*$/, "")
    .replace(/:[^/:]*$/, "");

/** Whether a container beside the application may be an instance of it too: its image is the same or not said, or it is given a role of ours, or one nobody can read here. */
const mayBeAnInstance = (one: Parsed, app: Parsed, reading: Reading): boolean => {
  const image = repositoryOf(one);
  return (
    image === undefined || image === repositoryOf(app) || mayBeGivenOurRole(commandOf(one, reading))
  );
};

/** Says of the containers beside the application that no rule was held to them. */
function noteOthers(
  workload: string,
  app: Parsed,
  others: readonly Parsed[],
  reading: Reading,
): void {
  for (const one of others) {
    const isInstance = mayBeAnInstance(one, app, reading);
    reading.note(
      isInstance ? "deploy.workload-not-checked" : "deploy.container-not-checked",
      isInstance ? DeploySeverity.Unverified : DeploySeverity.Warning,
      `${workload}: ${nameOf(app)} is checked as the application, ${nameOf(one)} not${isInstance ? ", which may be an instance of it too: run it in a workload of its own" : ""}`,
    );
  }
}

/**
 * The application's container among those of a workload: the only one, the one named `app`, the one on the adapter's
 * port, or the only one with a probe. The others, and the `sidecars` started before them, are said to be unchecked; when none of it tells which, that is an error.
 */
export function appContainerOf(
  workload: string,
  containers: readonly Parsed[],
  reading: Reading,
  sidecars: readonly Parsed[] = [],
): Parsed | undefined {
  const [first] = containers;
  if (first === undefined) {
    reading.unreadable(workload, "has no container");
    return undefined;
  }
  if (containers.length === 1) {
    noteOthers(workload, first, sidecars, reading);
    return first;
  }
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
  noteOthers(workload, app, [...containers.filter((one) => one !== app), ...sidecars], reading);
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
  // Stryker disable next-line StringLiteral: equivalent: SLEEP capture group 2 is ([smhd]?) and never undefined
  if (slept !== null) return Math.ceil(Number(slept[1]) * (UNIT_SECONDS[slept[2] ?? ""] ?? 1));
  reading.note(
    "deploy.pre-stop-not-timed",
    DeploySeverity.Unverified,
    `${workload} has a preStop hook that is not one sleep: its time is not counted in the grace period it needs. Use lifecycle.preStop.sleep`,
  );
  return 0;
}

/** The platform's timers of a probe that names none. */
const PROBE_DEFAULTS = { period: 10, timeout: 1, threshold: 3 };

/** Why a probe may ask something else than the application: a host of its own, or a port that is neither the adapter's nor one of the container's. */
function elsewhereOf(container: Parsed, probe: Parsed): string | undefined {
  const host = at(probe, "httpGet", "host");
  if (host !== undefined && host !== null) return `asks the host ${JSON.stringify(host)}`;
  const port = at(probe, "httpGet", "port");
  if (port === undefined || port === null || port === DEPLOY_PORT) return undefined;
  const ports = at(container, "ports");
  const isOwn =
    Array.isArray(ports) &&
    ports.some((one) => at(one, "containerPort") === port || at(one, "name") === port);
  return isOwn ? undefined : `asks port ${JSON.stringify(port)}, which the container does not name`;
}

/** A Kubernetes or Cloud Run probe: `httpGet` with its timers (the platform defaults where a manifest says none). */
export function probeOf(
  container: Parsed,
  field: string,
  reading: Reading,
): DeployProbe | undefined {
  const probe = at(container, field);
  if (probe === undefined || probe === null) return undefined;
  return {
    // the adapter routes on the path alone
    path: reading.text(probe, "httpGet", "path")?.split("?")[0],
    periodSeconds: reading.count(probe, "periodSeconds") ?? PROBE_DEFAULTS.period,
    timeoutSeconds: reading.count(probe, "timeoutSeconds") ?? PROBE_DEFAULTS.timeout,
    failureThreshold: reading.count(probe, "failureThreshold") ?? PROBE_DEFAULTS.threshold,
    graceSeconds: reading.count(probe, "terminationGracePeriodSeconds"),
    elsewhere: elsewhereOf(container, probe),
  };
}
