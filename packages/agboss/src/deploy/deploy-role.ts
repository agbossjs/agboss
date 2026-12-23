import { ExecutionRole } from "../app/execution-role.js";
import type { DeployRole } from "./deploy-model.js";
import type { Reading } from "./deploy-read.js";

const ROLES: ReadonlyMap<string, ExecutionRole> = new Map(
  Object.values(ExecutionRole).map((role) => [role, role]),
);

/** What `--role` names in the words of a command: `--role worker` or `--role=worker`. */
function flaggedRole(words: readonly string[]): string | undefined {
  const flag = words.indexOf("--role");
  return flag === -1
    ? words.find((word) => word.startsWith("--role="))?.slice("--role=".length)
    : words[flag + 1];
}

/**
 * The role a workload runs: its `agboss.dev/role` label and the `--role` of its command, which must agree, else `all`. A
 * role that is none, and a label that says another than the command, are problems and the workload is held to every
 * rule (`all`): a label must not switch a rule off.
 */
export function roleOf(
  name: string,
  given: { readonly label: string | undefined; readonly words: readonly string[] },
  reading: Reading,
): ExecutionRole {
  const flagged = flaggedRole(given.words);
  for (const role of [given.label, flagged])
    if (role !== undefined && !ROLES.has(role)) {
      reading.unreadable(`the role of ${name}`, `is "${role}", which no serving instance runs`);
      return ExecutionRole.All;
    }
  if (given.label !== undefined && flagged !== undefined && given.label !== flagged) {
    reading.unreadable(
      `the role of ${name}`,
      `is "${given.label}" by its label and "${flagged}" by its command`,
    );
    return ExecutionRole.All;
  }
  return ROLES.get(given.label ?? flagged ?? "") ?? ExecutionRole.All;
}

const joined = (words: readonly string[]): string => words.join(" ");

/** Whether a one-shot workload (a `Job`) is the rollout's migration: its label says so, or its command runs `migrate`. */
export const isMigrationJob = (label: string | undefined, words: readonly string[]): boolean =>
  label === ("migrate" satisfies DeployRole) || /\bmigrate\b/.test(joined(words));

/** Whether a command is `agboss db migrate`: what tells an ECS migration task from a service, whose definitions are one kind. */
export const runsMigration = (words: readonly string[]): boolean =>
  /(?:^|\s)db migrate(?:\s|$)/.test(joined(words));
