import {
  HoldoutRefusal,
  HoldoutUnavailableError,
  verifyHoldoutChain,
  type ChainAccess,
  type HoldoutState,
} from "@agboss/core/internal";
import {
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
import { pinnedOf, suitePinsOf } from "./holdout-pins.js";
import {
  pinProblemsOf,
  statusLinesOf,
  statusOf,
  storedProblemsOf,
  unverifiedSetsMessage,
  unverifiedStateMessage,
} from "./holdout-status.js";

/** `agboss holdout <status|verify|burn|rotate>` (#1468, decision 127): the verb the CLI parsed, first of the positionals. */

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
    pin: access.pin,
    requirePin: access.requirePin,
  });
  if (!state.ok)
    throw new CliError(
      "eval-blocked",
      "eval.holdout-unavailable",
      unverifiedStateMessage(state.findings),
      { nextCommand: "agboss holdout verify", details: { findings: state.findings } },
    );
  return state;
}

/** The checkpoint to pin outside the store: the sequence and the id of the chain's last record. */
const checkpointOf = (head: HoldoutState["head"]): string | undefined =>
  head === undefined ? undefined : `${String(head.seq)}:${head.recordId}`;

/** `agboss holdout status`: figures per suite; nothing is changed and no case is read. */
async function statusCommand(context: CommandContext): Promise<CommandOutcome> {
  const root = context.io.cwd;
  const state = await stateOf(accessOf(context, root, storeOf(context)));
  const pins = await suitePinsOf(context, textOption(context.values, "suite"));
  const statuses = statusOf(state, pins, readGatesPolicy(root)?.eval?.holdoutBudget, new Date());
  for (const one of statuses) for (const line of statusLinesOf(one)) context.say(line);
  if (statuses.length === 0)
    context.say("no suite pins a holdoutReference and the store holds no record");
  return { result: { suites: statuses, head: state.head } };
}

/** `agboss holdout verify`: the chain, the pins and the stored sets; prints no case, exits 8 when anything does not verify. */
async function verifyCommand(context: CommandContext): Promise<CommandOutcome> {
  const access = accessOf(context, context.io.cwd, storeOf(context));
  const state = await stateOf(access);
  const pins = pinnedOf(await suitePinsOf(context, textOption(context.values, "suite")));
  const problems = [
    ...pinProblemsOf(state, pins),
    ...(await storedProblemsOf(state, pins, (digest) => access.store.readBundle(digest))),
  ];
  if (problems.length > 0)
    throw new CliError(
      "eval-blocked",
      "eval.holdout-unavailable",
      unverifiedSetsMessage(problems),
      { details: { problems } },
    );
  context.say(`ok: the holdout verifies (${String(state.records.length)} records)`);
  return {
    result: {
      verified: true,
      records: state.records.length,
      suites: [...state.suites.keys()].sort(),
      head: state.head,
      checkpoint: checkpointOf(state.head),
    },
  };
}

const VERBS = new Map([
  ["status", statusCommand],
  ["verify", verifyCommand],
  ["burn", holdoutBurnCommand],
  ["rotate", holdoutRotateCommand],
]);

export const handle: CommandHandler = async (context) => {
  const run = VERBS.get(String(context.positionals[0]));
  if (run === undefined)
    throw usageError(
      "holdout",
      "usage.missing-argument",
      "expected agboss holdout status | verify | burn | rotate",
    );
  return withRefusal(() => run(context));
};
