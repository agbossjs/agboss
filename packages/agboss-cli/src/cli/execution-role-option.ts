import { ExecutionRole } from "@agboss/core";
import { textOption, type CommandContext } from "./context.js";
import { usageError } from "./errors.js";

/** The roles by their text. */
const ROLES: ReadonlyMap<string, ExecutionRole> = new Map(
  Object.values(ExecutionRole).map((role) => [role, role]),
);

/**
 * `--role <all|ingress|api|worker>` of `agboss dev` (#1614): the execution role of the instance it runs; `undefined`
 * when none is given. A value outside the four is a usage error naming them.
 */
export function roleOption(context: CommandContext): ExecutionRole | undefined {
  const given = textOption(context.values, "role");
  if (given === undefined) return undefined;
  const role = ROLES.get(given);
  if (role === undefined)
    throw usageError(
      context.command,
      "usage.option-value",
      `option --role is one of ${Object.values(ExecutionRole).join(", ")} — not "${given}"`,
    );
  return role;
}
