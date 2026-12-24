import type { PauseActor, PauseCallerOptions } from "@agboss/core";
import { flagOption, textOption, type CommandContext } from "./context.js";
import { tenantOptionOf, usageError } from "./errors.js";
export {
  ACTOR,
  ALL_TENANTS,
  OPERATOR_BASE,
  OPERATOR_REMOTE,
  ORG,
  REMOTE_OPTIONS,
  TENANT,
  YES,
} from "./operator-option-specs.js";
import { actorFromOption, checkedKeyOption } from "./run-context.js";

/** The options and checks the operator commands share (#1624): the tenant, the audited actor and the confirmation. */

/** `--tenant <id>`, as a key's text. */
export const tenantOf = (context: CommandContext, command: string): string | undefined =>
  tenantOptionOf(command, textOption(context.values, "tenant"));

/** `--tenant <id>` or `--all-tenants`, never both. */
export function scopeOf(
  context: CommandContext,
  command: string,
): { readonly tenantId?: string; readonly allTenants?: true } {
  const tenantId = tenantOf(context, command);
  if (!flagOption(context.values, "all-tenants")) return tenantId === undefined ? {} : { tenantId };
  if (tenantId !== undefined)
    throw usageError(
      command,
      "usage.option-value",
      "name --tenant <id> or --all-tenants, not both",
    );
  return { allTenants: true };
}

/** `--actor <id> [--org <orgId>]`: the operator, or `undefined`; `--org` alone is a usage error. */
export function actorOf(context: CommandContext, command: string): PauseActor | undefined {
  const id = textOption(context.values, "actor");
  const orgId = textOption(context.values, "org");
  if (id === undefined) {
    if (orgId !== undefined)
      throw usageError(command, "usage.option-value", "option --org needs --actor <id>");
    return undefined;
  }
  return {
    id: checkedKeyOption(command, "actor", id),
    ...(orgId === undefined ? {} : { orgId: checkedKeyOption(command, "org", orgId) }),
  };
}

/** A change nobody can be asked about is a dry run, or confirmed (`--yes`): else `usage.confirmation-required`. */
export function assertConfirmed(context: CommandContext, line: string, what: string): void {
  if (flagOption(context.values, "dry-run") || flagOption(context.values, "yes")) return;
  throw usageError(
    line,
    "usage.confirmation-required",
    `agboss ${line} ${what}: add --dry-run to see what would change, or --yes to do it${context.io.stdinIsTTY === true ? "" : " (stdin is not a terminal: nothing is asked)"}`,
    {
      hint: "run it with --dry-run first, then with --yes once it is the change meant",
      nextCommand: `agboss ${line} ${context.positionals.slice(1).join(" ")} --dry-run`.replace(
        /\s+/gu,
        " ",
      ),
    },
  );
}

/** The one positional the command takes after its subcommand, as a key's text. */
export function idArgument(context: CommandContext, command: string, what: string): string {
  const [, id, ...rest] = context.positionals;
  if (id === undefined || rest.length > 0)
    throw usageError(command, "usage.missing-argument", `expected agboss ${command} <${what}>`);
  return checkedKeyOption(command, what, id);
}

/** `--any-assignee` as the call takes it: only beside `--answered-by`, so the operator who overrides is named. */
function anyAssigneeOption(
  context: CommandContext,
  command: string,
  answeredBy: string | undefined,
): { readonly anyAssignee?: true } {
  if (!flagOption(context.values, "any-assignee")) return {};
  if (answeredBy !== undefined) return { anyAssignee: true };
  throw usageError(
    command,
    "usage.option-value",
    "option --any-assignee needs --answered-by <actor>: name the operator",
  );
}

/**
 * Who calls: `--answered-by <actor> [--org]` for a channel's pause, `--owner <ownerId>` for an owner's, or neither;
 * `--any-assignee` (only with `--answered-by`) lets that operator act on a pause assigned to someone else.
 */
export function pauseCallerOf(context: CommandContext, command: string): PauseCallerOptions {
  const tenantId = tenantOf(context, command);
  const owner = textOption(context.values, "owner");
  const given = textOption(context.values, "answered-by");
  const org = textOption(context.values, "org");
  if (given !== undefined && owner !== undefined)
    throw usageError(
      command,
      "usage.option-value",
      "pass --answered-by <actor> (a channel's pause) or --owner <ownerId> (an owner's pause), not both",
    );
  if (org !== undefined && given === undefined)
    throw usageError(command, "usage.option-value", "option --org needs --answered-by <actor>");
  const override = anyAssigneeOption(context, command, given);
  const actor = actorFromOption(command, given);
  const base = tenantId === undefined ? {} : { tenantId };
  if (actor !== undefined)
    return {
      ...base,
      actor: org === undefined ? actor : { ...actor, orgId: checkedKeyOption(command, "org", org) },
      ...override,
    };
  return owner === undefined
    ? base
    : { ...base, ownerId: checkedKeyOption(command, "owner", owner) };
}
