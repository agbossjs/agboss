import { ExecutionRole } from "../app/execution-role.js";
import type { DeployProbe, DeployRole } from "./deploy-model.js";
import { ROLE_LABEL } from "./generate-types.js";
import type { Parsed } from "./yaml-scalar.js";

/** Reads into a parsed manifest without trusting its shape: every accessor answers `undefined` for what is not there. */
export const at = (value: Parsed | undefined, ...path: readonly string[]): Parsed | undefined => {
  let current: Parsed | undefined = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = current[key];
  }
  return current;
};

export const textAt = (
  value: Parsed | undefined,
  ...path: readonly string[]
): string | undefined => {
  const found = at(value, ...path);
  return typeof found === "string" || typeof found === "number" || typeof found === "boolean"
    ? String(found)
    : undefined;
};

export const numberAt = (
  value: Parsed | undefined,
  ...path: readonly string[]
): number | undefined => {
  const found = Number(textAt(value, ...path));
  return textAt(value, ...path) === undefined || Number.isNaN(found) ? undefined : found;
};

export const listAt = (
  value: Parsed | undefined,
  ...path: readonly string[]
): readonly Parsed[] => {
  const found = at(value, ...path);
  return Array.isArray(found) ? found : [];
};

const ROLES: readonly string[] = [...Object.values(ExecutionRole), "migrate"];

/** The role a workload runs: its `agboss.dev/role` label, else `--role` in its arguments, else `all`. */
export function roleOf(label: string | undefined, args: readonly Parsed[]): DeployRole {
  const given = label ?? String(args[args.indexOf("--role") + 1] ?? "");
  return ROLES.includes(given) ? (given as DeployRole) : ExecutionRole.All;
}

export const roleLabelOf = (
  value: Parsed | undefined,
  ...path: readonly string[]
): string | undefined => textAt(value, ...path, ROLE_LABEL);

/** A Kubernetes or Cloud Run probe: `httpGet` with its timers (the platform defaults where a manifest says none). */
export function probeOf(
  value: Parsed | undefined,
  defaults: { readonly period: number; readonly timeout: number; readonly threshold: number },
): DeployProbe | undefined {
  if (value === undefined || at(value) === null) return undefined;
  return {
    path: textAt(value, "httpGet", "path"),
    periodSeconds: numberAt(value, "periodSeconds") ?? defaults.period,
    timeoutSeconds: numberAt(value, "timeoutSeconds") ?? defaults.timeout,
    failureThreshold: numberAt(value, "failureThreshold") ?? defaults.threshold,
  };
}
