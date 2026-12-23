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

/** The words of a command: its items as text, joined; what is no scalar is no word. */
export const commandAt = (value: Parsed | undefined, ...path: readonly string[]): string =>
  listAt(value, ...path)
    .map((word) => textAt(word) ?? "")
    .join(" ");

const ROLES: ReadonlyMap<string | undefined, DeployRole> = new Map<string, DeployRole>([
  ...Object.values(ExecutionRole).map((role) => [role, role] as const),
  ["migrate", "migrate"],
]);

/** The role a workload runs: its `agboss.dev/role` label, else `--role` in its arguments, else `all`. */
export function roleOf(label: string | undefined, args: readonly Parsed[]): DeployRole {
  const flag = args.indexOf("--role");
  const given = label ?? (flag === -1 ? undefined : textAt(args[flag + 1]));
  return ROLES.get(given) ?? ExecutionRole.All;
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
