import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { checkEvalSuite, loadEvalSuites, writtenCasesOf } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  loadOptions,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { writeOutputFile } from "./output-file.js";
import { suiteOf } from "./run-cli.js";

/**
 * `agboss eval extract-cases [--suite <name>] [--out <file>] [--json]` (#888): the cases written in a suite's source, as a JSONL
 * dataset — one case a line — to graduate a suite that has grown past what belongs in TypeScript. Nothing edits the `.ts`: the
 * person moves the suite to `casesFrom: "<file>"` and drops the cases written out. A case that holds anything but data (a
 * class, a function, a hook, `toolCall(Tool)`) cannot be a line of data: it is listed with where, and left in the source.
 * Moving a case between the source and a dataset changes no approval (#1466, #1467).
 */

const COMMAND = "eval extract-cases";

const isPlainObject = (value: object): boolean => {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isScalar = (value: unknown): boolean =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

/** Where in a value the first thing that is not data is, or `undefined` when it is all data. */
export function notDataAt(value: unknown, path = ""): string | undefined {
  const here = path === "" ? "(case)" : path;
  if (isScalar(value)) return undefined;
  if (typeof value !== "object" || value === null) return here;
  if (Array.isArray(value))
    return value.map((one, index) => notDataAt(one, `${path}[${String(index)}]`)).find(Boolean);
  if (!isPlainObject(value)) return here;
  return Object.entries(value)
    .filter(([, inner]) => inner !== undefined)
    .map(([key, inner]) => notDataAt(inner, path === "" ? key : `${path}.${key}`))
    .find(Boolean);
}

/** What the command did for the suite. */
export interface ExtractResult {
  readonly suite: string;
  readonly file: string;
  readonly extracted: readonly string[];
  readonly left: readonly { readonly case: string; readonly at: string }[];
}

export async function evalExtractCasesCommand(context: CommandContext): Promise<CommandOutcome> {
  const loaded = await loadCliApplication(context);
  const found = suiteOf(context, await loadEvalSuites(loaded.application, loadOptions(context)));
  checkEvalSuite(loaded.application, found.suite);
  const cases = writtenCasesOf(found.suite) ?? [];
  const extracted: { name: string; line: string }[] = [];
  const left: { case: string; at: string }[] = [];
  for (const one of cases) {
    const at = notDataAt(one);
    if (at === undefined) extracted.push({ name: one.name, line: JSON.stringify(one) });
    else left.push({ case: one.name, at });
  }
  if (extracted.length === 0)
    throw usageError(
      COMMAND,
      "usage.option-value",
      cases.length === 0
        ? `${found.name} has no case written in its source`
        : `no case of ${found.name} is data only: ${String(left.length)} left in the source`,
    );
  const out =
    textOption(context.values, "out") ?? join(dirname(found.file), "cases", `${found.name}.jsonl`);
  const file = resolve(context.io.cwd, out);
  if (existsSync(file))
    throw usageError(
      COMMAND,
      "usage.option-value",
      `${out} exists: it is not overwritten, name another with --out`,
    );
  writeOutputFile(context, file, `${extracted.map((one) => one.line).join("\n")}\n`);
  context.say(
    `${String(extracted.length)} cases → ${file}; ${String(left.length)} left in the source (not data)`,
  );
  for (const one of left) context.say(`left: ${one.case} — ${one.at} is not data`);
  context.say(
    `next: casesFrom: "${out}" in ${found.name}, and drop the extracted cases from its source`,
  );
  const result: ExtractResult = {
    suite: found.name,
    file,
    extracted: extracted.map((one) => one.name),
    left,
  };
  return { result, created: [file] };
}
