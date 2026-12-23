import { ExecutionRole } from "../app/execution-role.js";
import { DeploySeverity, type DeployRole } from "./deploy-model.js";
import type { CommandRun } from "./deploy-command.js";
import type { Reading } from "./deploy-read.js";

const ROLES: ReadonlyMap<string, ExecutionRole> = new Map(
  Object.values(ExecutionRole).map((role) => [role, role]),
);

/** Every value `--role` is given in the words of a process: `--role worker` or `--role=worker`; `""` for a flag with none. */
const flaggedRoles = (words: readonly string[]): readonly string[] =>
  words.flatMap((word, at) => {
    if (word === "--role") return [words[at + 1] ?? ""];
    return word.startsWith("--role=") ? [word.slice("--role=".length)] : [];
  });

/** Whether a process says it is an instance of the application: it is given a role. */
export const isGivenRole = (words: readonly string[]): boolean => flaggedRoles(words).length > 0;

function undecided(name: string, why: string, reading: Reading): ExecutionRole {
  reading.note(
    "deploy.role-not-verified",
    DeploySeverity.Unverified,
    `the role of ${name} is not known: ${why}. It is held to the rules of every role; give the process --role <role> in the manifest`,
  );
  return ExecutionRole.All;
}

/**
 * The role a workload runs: the `--role` of the process its command starts. A label is a second statement of it and never
 * switches a rule off: one the command does not confirm leaves the role unverified, one that says another, or a role that is
 * none, is a problem. In each of these cases, and with neither, the workload is held to every rule (`all`).
 */
export function roleOf(
  name: string,
  given: { readonly label: string | undefined; readonly run: CommandRun },
  reading: Reading,
): ExecutionRole {
  const { label, run } = given;
  const flagged = run.kind === "process" ? flaggedRoles(run.words) : [];
  for (const role of [label, ...flagged])
    if (role !== undefined && !ROLES.has(role)) {
      reading.unreadable(`the role of ${name}`, `is "${role}", which no serving instance runs`);
      return ExecutionRole.All;
    }
  if (run.kind === "undecided") return undecided(name, run.why, reading);
  const [first, ...others] = flagged;
  if (others.some((role) => role !== first))
    return undecided(name, `its command gives --role ${flagged.join(" and ")}`, reading);
  if (first === undefined)
    return label === undefined || label === ExecutionRole.All
      ? ExecutionRole.All
      : undecided(name, `its label says "${label}" and its command says no role`, reading);
  if (label !== undefined && label !== first) {
    reading.unreadable(
      `the role of ${name}`,
      `is "${label}" by its label and "${first}" by its command`,
    );
    return ExecutionRole.All;
  }
  return ROLES.get(first) ?? ExecutionRole.All;
}

/**
 * Whether a one-shot workload (a `Job`) is the rollout's migration: one of its containers runs the migration, or its label or its
 * command says so (`./migrate.sh`) — and none starts an instance, with a role or after the migration.
 */
export function isMigrationJob(
  label: string | undefined,
  containers: readonly { readonly words: readonly string[]; readonly run: CommandRun }[],
): boolean {
  const serves = containers.some(
    ({ run }) =>
      run.kind === "undecided" ||
      (run.kind === "process" && (run.migratesFirst || isGivenRole(run.words))),
  );
  if (serves) return false;
  return (
    label === ("migrate" satisfies DeployRole) ||
    containers.some(
      ({ words, run }) => run.kind === "migration" || /\bmigrate\b/.test(words.join(" ")),
    )
  );
}
