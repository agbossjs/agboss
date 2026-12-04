import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  appendHoldoutRecord,
  bundleOfRecords,
  custodianPayloadOf,
  holdoutReferenceOf,
  parseDatasetRecords,
  readHoldoutState,
  type HoldoutBundle,
  type SuiteState,
} from "@agboss/core/internal";
import {
  flagOption,
  requiredText,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { accessOf, storeOf } from "./holdout-access.js";
import { custodianOf, latestSetOf, requireTerminal } from "./holdout-custodian.js";

/**
 * `agboss holdout rotate --suite <name> --cases <file> --key <path> [--replace] [--retire-previous]` (#1468, decision 127): a fresh
 * immutable reference signed by the custodian. The cases of the file (JSONL or YAML, as `casesFrom` reads them) are added to the
 * set in force — and settle the replacements owed — or, with `--replace`, are the whole set; the first one of a suite publishes it.
 * The sets in force stay in force, until `--retire-previous` takes them out, so `main` keeps a reference that works until a pull
 * request pins the new one.
 */

const COMMAND = "holdout rotate";

/** The set the command makes: the cases of the file, with the cases already in force unless they are replaced. */
async function newSetOf(
  context: CommandContext,
  access: Parameters<typeof latestSetOf>[0],
  held: SuiteState | undefined,
  file: string,
): Promise<HoldoutBundle> {
  const given = parseDatasetRecords(file, readFileSync(resolve(context.io.cwd, file), "utf8"));
  if ("problem" in given)
    throw usageError(
      COMMAND,
      "usage.option-value",
      "--cases is not a readable JSONL or YAML dataset",
    );
  const before =
    held === undefined || flagOption(context.values, "replace")
      ? []
      : (await latestSetOf(access, held)).cases.map((one) => one.record);
  const made = bundleOfRecords([...before, ...given.records]);
  if ("bundle" in made) return made.bundle;
  throw usageError(
    COMMAND,
    "usage.option-value",
    `the set cannot be made of these cases (${made.problem}): each is an object with a unique non-empty name, and there is at least one`,
  );
}

export async function holdoutRotateCommand(context: CommandContext): Promise<CommandOutcome> {
  const suite = requiredText(context.values, "suite");
  const file = requiredText(context.values, "cases");
  const key = requiredText(context.values, "key");
  if ([suite, file, key].includes(""))
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      "--suite <name> --cases <file> --key <custodian key> [--replace] [--retire-previous]",
    );
  requireTerminal(
    context,
    COMMAND,
    `agboss holdout rotate --suite ${suite} --cases ${file} --key ${key}`,
  );
  const access = accessOf(context, context.io.cwd, storeOf(context));
  const signer = custodianOf(context, access, key);
  const held = (await readHoldoutState(access)).suites.get(suite);
  const bundle = await newSetOf(context, access, held, file);
  const reference = holdoutReferenceOf(bundle.digest);
  await access.store.writeBundle(bundle.digest, bundle.text);
  const retires =
    held !== undefined && flagOption(context.values, "retire-previous")
      ? [...held.sets.keys()]
      : [];
  const kind = held === undefined ? "publish" : "rotate";
  const { record } = await appendHoldoutRecord(access, signer, (state, place) =>
    custodianPayloadOf(state, { kind, suite, reference, bundle, retires }, place),
  );
  context.say(
    `${kind === "publish" ? "published" : "rotated"} ${reference} (${String(bundle.cases.length)} cases): pin it as holdoutReference of ${suite} in a pull request`,
  );
  return {
    result: { suite, holdoutReference: reference, cases: bundle.cases.length, seq: record.seq },
  };
}
