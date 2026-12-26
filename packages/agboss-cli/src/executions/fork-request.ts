import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ForkBoundaryMode, ForkExecutionRequest } from "@agboss/core";
import { usd } from "@agboss/core/units";
import { flagOption, listOption, textOption, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { idArgument } from "../cli/operator-options.js";
import { mocksOf } from "../cli/run-dry-run.js";
import { executionFromOption, tenantFromOption } from "../cli/run-context.js";
import { ownerCallerOf } from "../cli/thread-caller.js";
import { isRemote } from "../operator/remote-options.js";

/** What `agboss executions fork` asks of `app.fork` (#1621), read and checked before the application starts. */

export const FORK = "executions fork";

/** The flags only a dry run can honour: on a live fork each would leave a write the caller believes answered. */
const DRY_RUN_ONLY = [
  "mock-tool",
  "mock-action",
  "mock-a2a",
  "mock-mcp",
  "replay-reads",
  "freeze-boundaries",
  "auto-approve",
  "strict-dry-run",
];

/** What changes the fork's agents: a live fork does not keep it, so it would go on without it after a pause. */
const UNKEPT = ["prompt", "prompt-file", "model"];

const conflict = (message: string) => usageError(FORK, "usage.option-conflict", message);

const isGiven = (context: CommandContext, name: string): boolean =>
  flagOption(context.values, name) || listOption(context.values, name).length > 0;

/** The `<name>=<value>` pairs of a repeatable flag; the same name twice is refused, for one of the two would be lost. */
function pairsOf(context: CommandContext, flag: string, value: string): [string, string][] {
  const pairs = listOption(context.values, flag).map((given): [string, string] => {
    const at = given.indexOf("=");
    if (at <= 0 || at === given.length - 1)
      throw usageError(FORK, "usage.option-value", `option --${flag} takes <name>=${value}`);
    return [given.slice(0, at), given.slice(at + 1)];
  });
  assertOnce(
    pairs.map(([name]) => name),
    `--${flag}`,
  );
  return pairs;
}

function assertOnce(names: readonly string[], flags: string): void {
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice !== undefined) throw conflict(`${twice} is given twice by ${flags}: give it once`);
}

/** The text of a `--prompt-file`. */
function promptIn(context: CommandContext, path: string): string {
  const file = resolve(context.io.cwd, path);
  if (existsSync(file)) return readFileSync(file, "utf8");
  throw usageError(FORK, "input.file-not-found", `option --prompt-file: ${path} does not exist`);
}

function overridesOf(context: CommandContext): Pick<ForkExecutionRequest, "overrides"> {
  const files = pairsOf(context, "prompt-file", "<file>").map(([agent, path]): [string, string] => [
    agent,
    promptIn(context, path),
  ]);
  const prompts = [...pairsOf(context, "prompt", "<text>"), ...files];
  assertOnce(
    prompts.map(([agent]) => agent),
    "--prompt and --prompt-file",
  );
  const models = pairsOf(context, "model", "[<provider>:]<model>");
  const mocks = mocksOf(context, FORK);
  const overrides = {
    ...(prompts.length === 0 ? {} : { prompts: Object.fromEntries(prompts) }),
    ...(models.length === 0 ? {} : { models: Object.fromEntries(models) }),
    ...(Object.keys(mocks).length === 0 ? {} : { mocks }),
  };
  return Object.keys(overrides).length === 0 ? {} : { overrides };
}

/** `--replay-reads` or `--freeze-boundaries`, never both. */
function boundaryModeOf(context: CommandContext): { readonly boundaryMode?: ForkBoundaryMode } {
  const isFrozen = flagOption(context.values, "freeze-boundaries");
  if (!flagOption(context.values, "replay-reads"))
    return isFrozen ? { boundaryMode: "frozen" } : {};
  if (isFrozen) throw conflict("pass --replay-reads or --freeze-boundaries, not both");
  return { boundaryMode: "replay-then-live" };
}

/** A number above 0; `isWhole` for a count. */
function amountOf(context: CommandContext, name: string, isWhole: boolean): number | undefined {
  const given = textOption(context.values, name);
  if (given === undefined) return undefined;
  const amount = Number(given);
  if (amount > 0 && (isWhole ? Number.isSafeInteger(amount) : Number.isFinite(amount)))
    return amount;
  throw usageError(
    FORK,
    "usage.option-value",
    `option --${name} needs a ${isWhole ? "whole " : ""}number above 0, got "${given}"`,
  );
}

function capOf(context: CommandContext): Pick<ForkExecutionRequest, "maxSpendUsd" | "maxTokens"> {
  const spend = amountOf(context, "max-spend", false);
  const maxTokens = amountOf(context, "max-tokens", true);
  return {
    ...(spend === undefined ? {} : { maxSpendUsd: usd(spend) }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

function dryRunOf(context: CommandContext, isLive: boolean): Pick<ForkExecutionRequest, "dryRun"> {
  if (isLive) return { dryRun: false };
  return {
    dryRun: {
      ...(flagOption(context.values, "strict-dry-run") ? { onUnstubbedWrite: "fail" } : {}),
      ...(flagOption(context.values, "auto-approve") ? { pausePolicy: "auto-approve" } : {}),
    },
  };
}

/** The word for a live fork that can reach no effect: an empty flag would say nothing. */
const NO_EFFECTS = "none";

/** `--ack-effects <id>[,<id>…]`, repeatable; `undefined` when it is not given: nobody has read the list yet. */
function acknowledgedOf(context: CommandContext): readonly string[] | undefined {
  const given = listOption(context.values, "ack-effects");
  if (given.length === 0) return undefined;
  const ids = given.flatMap((one) => one.split(",")).map((id) => id.trim());
  if (ids.includes(""))
    throw usageError(
      FORK,
      "usage.option-value",
      `option --ack-effects takes the ids of the effects, comma-separated, or ${NO_EFFECTS}`,
    );
  if (ids.length === 1 && ids[0] === NO_EFFECTS) return [];
  if (ids.includes(NO_EFFECTS))
    throw conflict(`--ack-effects ${NO_EFFECTS} says there is no effect: pass it alone`);
  assertOnce(ids, "--ack-effects");
  return ids;
}

/** Refuses the flags a live fork cannot honour, and the acknowledgement of a dry run. */
function assertMode(context: CommandContext, isLive: boolean): void {
  if (isRemote(context)) {
    if (isLive)
      throw conflict(
        "option --live-effects cannot be used with --remote: a fork from a remote control plane is always a dry run",
      );
    if (textOption(context.values, "records") !== undefined)
      throw conflict("pass --remote or --records, not both");
  }
  if (!isLive) {
    if (isGiven(context, "ack-effects"))
      throw conflict("option --ack-effects is for a fork with --live-effects");
    if (isGiven(context, "confirm-surrogate-live"))
      throw conflict("option --confirm-surrogate-live is for a fork with --live-effects");
    return;
  }
  const stray = DRY_RUN_ONLY.find((name) => isGiven(context, name));
  if (stray !== undefined)
    throw conflict(`option --${stray} is a dry run's: a fork with --live-effects makes its calls`);
  const unkept = UNKEPT.find((name) => isGiven(context, name));
  if (unkept !== undefined)
    throw conflict(
      `option --${unkept} is a dry run's: it is not kept with the execution, so a live fork would go on without it after a pause or on another instance; deploy the change and fork then`,
    );
}

/** `--tenant <id|json>` and `--execution <json>`: the contexts the fork runs with, and the tenant it reads the source in. */
function contextsOf(
  context: CommandContext,
): Pick<ForkPlan["request"], "tenantId" | "tenant" | "execution"> {
  const { tenant, tenantId } = tenantFromOption(FORK, textOption(context.values, "tenant"));
  const execution = executionFromOption(FORK, textOption(context.values, "execution"));
  return {
    ...(tenantId === undefined ? {} : { tenantId }),
    ...(tenant === undefined ? {} : { tenant: { ...tenant } }),
    ...(execution === undefined ? {} : { execution }),
  };
}

/** A fork as the command line asks for it. */
export interface ForkPlan {
  readonly request: ForkExecutionRequest & { readonly tenantId?: string };
  readonly isLive: boolean;
  /** Whether the caller named what a live fork can do again (`--ack-effects`): without it nothing is run. */
  readonly isAcknowledged: boolean;
}

export function forkPlanOf(context: CommandContext): ForkPlan {
  const { values } = context;
  const executionId = idArgument(context, FORK, "executionId");
  const fromStep = textOption(values, "from-step");
  if (fromStep === undefined)
    throw usageError(
      FORK,
      "usage.missing-option",
      "option --from-step <nodeId[:visit]> is required: the step the fork starts at",
    );
  const isLive = flagOption(values, "live-effects");
  assertMode(context, isLive);
  const acknowledged = acknowledgedOf(context);
  return {
    isLive,
    isAcknowledged: acknowledged !== undefined,
    request: {
      ...ownerCallerOf(context, FORK),
      ...contextsOf(context),
      ...{ executionId, fromStep },
      ...overridesOf(context),
      ...boundaryModeOf(context),
      ...capOf(context),
      ...dryRunOf(context, isLive),
      ...(flagOption(values, "confirm-surrogate-live") ? { allowSurrogateLiveEffects: true } : {}),
      ...(flagOption(values, "surrogate-pii") ? { surrogatePii: true } : {}),
      ...(acknowledged === undefined ? {} : { acknowledgeNonIdempotentEffects: acknowledged }),
    },
  };
}
