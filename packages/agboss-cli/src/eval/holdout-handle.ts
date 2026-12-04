import {
  evalSuiteOf,
  HoldoutRefusal,
  HoldoutUnavailableError,
  loadEvalSuites,
  verifyHoldoutChain,
  type ChainAccess,
  type HoldoutState,
} from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  loadOptions,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { readGatesPolicy } from "../cli/gates-policy.js";
import { holdoutBurnCommand } from "./holdout-burn.js";
import { holdoutRotateCommand } from "./holdout-rotate.js";
import { accessOf, storeOf, unavailableOf, withRefusal } from "./holdout-access.js";
import {
  pinProblemsOf,
  statusLinesOf,
  statusOf,
  storedProblemsOf,
  type SuitePin,
} from "./holdout-status.js";

/** `agboss holdout <status|verify|burn|rotate>` (#1468, decision 127): the verb the CLI parsed, first of the positionals. */

/** The suites that pin a holdout reference, as the application declares them. */
async function pinsOf(context: CommandContext): Promise<readonly SuitePin[]> {
  const loaded = await loadCliApplication(context);
  const only = textOption(context.values, "suite");
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  if (only !== undefined && !found.some((one) => one.name === only))
    throw usageError("holdout", "usage.option-value", `no eval suite named "${only}"`);
  return found
    .filter((one) => only === undefined || one.name === only)
    .map((one) => {
      const meta = evalSuiteOf(one.suite);
      return {
        name: one.name,
        ...(meta?.holdoutReference === undefined
          ? {}
          : { holdoutReference: meta.holdoutReference }),
        ...(meta?.holdoutBudget === undefined ? {} : { holdoutBudget: meta.holdoutBudget }),
      };
    });
}

/** The state of the store's chain; a chain that does not verify is the holdout's refusal, with what did not verify. */
async function stateOf(access: ChainAccess): Promise<HoldoutState> {
  let text: string;
  try {
    text = await access.store.readChain();
  } catch {
    throw unavailableOf(new HoldoutUnavailableError({ reason: HoldoutRefusal.StoreFailed }));
  }
  const state = verifyHoldoutChain(text, access.registry, {
    mode: access.mode,
    now: access.now(),
    ...(access.pin === undefined ? {} : { pin: access.pin }),
    ...(access.requirePin === undefined ? {} : { requirePin: access.requirePin }),
  });
  if (!state.ok)
    throw new CliError(
      "eval-blocked",
      "eval.holdout-unavailable",
      `the holdout's signed state does not verify: ${state.findings.map((one) => one.message).join("; ")}`,
      { nextCommand: "agboss holdout verify", details: { findings: state.findings } },
    );
  return state;
}

/** `agboss holdout status`: figures per suite; nothing is changed and no case is read. */
async function statusCommand(context: CommandContext): Promise<CommandOutcome> {
  const root = context.io.cwd;
  const state = await stateOf(accessOf(context, root, storeOf(context)));
  const statuses = statusOf(
    state,
    await pinsOf(context),
    readGatesPolicy(root)?.eval?.holdoutBudget,
    new Date(),
  );
  for (const one of statuses) for (const line of statusLinesOf(one)) context.say(line);
  if (statuses.length === 0)
    context.say("no suite pins a holdoutReference and the store holds no record");
  return {
    result: { suites: statuses, ...(state.head === undefined ? {} : { head: state.head }) },
  };
}

/** `agboss holdout verify`: the chain, the pins and the stored sets; prints no case, exits 8 when anything does not verify. */
async function verifyCommand(context: CommandContext): Promise<CommandOutcome> {
  const root = context.io.cwd;
  const access = accessOf(context, root, storeOf(context));
  const state = await stateOf(access);
  const pins = await pinsOf(context);
  const problems = [
    ...pinProblemsOf(state, pins),
    ...(await storedProblemsOf(state, pins, (digest) => access.store.readBundle(digest))),
  ];
  if (problems.length > 0)
    throw new CliError(
      "eval-blocked",
      "eval.holdout-unavailable",
      `the holdout does not verify: ${problems.join("; ")}`,
      { details: { problems } },
    );
  context.say(
    `ok: the holdout's signed state verifies (${String(state.records.length)} records, ${String(state.suites.size)} suites)`,
  );
  return {
    result: {
      verified: true,
      records: state.records.length,
      suites: [...state.suites.keys()].sort(),
      ...(state.head === undefined ? {} : { head: state.head }),
      ...(state.head === undefined
        ? {}
        : { checkpoint: `${String(state.head.seq)}:${state.head.recordId}` }),
    },
  };
}

export const handle: CommandHandler = async (context) => {
  const [subcommand] = context.positionals;
  const run = {
    status: statusCommand,
    verify: verifyCommand,
    burn: holdoutBurnCommand,
    rotate: holdoutRotateCommand,
  }[subcommand ?? ""];
  if (run === undefined)
    throw usageError(
      "holdout",
      "usage.missing-argument",
      "expected agboss holdout status | verify | burn | rotate",
    );
  return withRefusal(() => run(context));
};
