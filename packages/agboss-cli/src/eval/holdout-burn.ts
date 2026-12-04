import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  appendHoldoutRecord,
  custodianPayloadOf,
  holdoutReferenceOf,
  parseDatasetRecords,
  readHoldoutState,
  withoutCase,
} from "@agboss/core/internal";
import { requiredText, type CommandContext, type CommandOutcome } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { accessOf, storeOf } from "./holdout-access.js";
import { custodianOf, latestSetOf, requireTerminal } from "./holdout-custodian.js";

/**
 * `agboss holdout burn --suite <name> --case <id> --visible-out <file> --key <path>` (#1468, decision 127): a case that had to be
 * opened to debug a failure leaves the hidden set. It is appended to the visible dataset, a new immutable reference without it is
 * stored and signed by the custodian, every set that held it is retired and one replacement is owed. Nothing is printed of the case.
 */

const COMMAND = "holdout burn";

/** Appends the case to the visible dataset unless a record of that name is already there (a retry writes it once). */
function appendVisible(file: string, record: Readonly<Record<string, unknown>>): void {
  const known = existsSync(file)
    ? parseDatasetRecords(file, readFileSync(file, "utf8"))
    : { records: [] };
  if ("problem" in known)
    throw usageError(COMMAND, "usage.option-value", "--visible-out is not a readable dataset");
  if (known.records.some((one) => (one as { name?: unknown } | null)?.name === record.name)) return;
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}

/** What the command is asked: the four it needs. */
function askedOf(context: CommandContext) {
  const asked = {
    suite: requiredText(context.values, "suite"),
    id: requiredText(context.values, "case"),
    out: requiredText(context.values, "visible-out"),
    key: requiredText(context.values, "key"),
  };
  if (Object.values(asked).includes(""))
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      "--suite <name> --case <id> --visible-out <file> --key <custodian key>",
    );
  return asked;
}

export async function holdoutBurnCommand(context: CommandContext): Promise<CommandOutcome> {
  const { suite, id, out, key } = askedOf(context);
  requireTerminal(
    context,
    COMMAND,
    `agboss holdout burn --suite ${suite} --case ${id} --visible-out ${out} --key ${key}`,
  );
  const access = accessOf(context, context.io.cwd, storeOf(context));
  const signer = custodianOf(context, access, key);
  const held = (await readHoldoutState(access)).suites.get(suite);
  if (held === undefined)
    throw usageError(COMMAND, "usage.option-value", `the store holds no holdout for "${suite}"`);
  const planned = withoutCase(await latestSetOf(access, held), id);
  if (planned === undefined)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "no case with that id is in the set in force, or it is the last one: a holdout is never empty",
    );
  appendVisible(resolve(context.io.cwd, out), planned.burned.record);
  const { remaining } = planned;
  const reference = holdoutReferenceOf(remaining.digest);
  await access.store.writeBundle(remaining.digest, remaining.text);
  const { record } = await appendHoldoutRecord(access, signer, (state, place) =>
    custodianPayloadOf(state, { kind: "burn", suite, reference, remaining, burnedId: id }, place),
  );
  const owed = record.kind === "burn" ? record.owed : 0;
  context.say(
    `burned ${id}: it is in ${out}; the set in force is now ${reference} (${String(remaining.cases.length)} cases); replacements owed: ${String(owed)}`,
  );
  return {
    result: { suite, burned: id, holdoutReference: reference, owed, seq: record.seq },
    modified: [out],
  };
}
