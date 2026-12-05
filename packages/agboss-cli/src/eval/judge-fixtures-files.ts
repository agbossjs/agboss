import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  checkEvalSuite,
  judgeFixturesPartOf,
  loadEvalSuites,
  modelJudgesOf,
} from "@agboss/core/internal";
import { JudgeFixtureKind, readJudgeFixtures, type JudgeFixture } from "@agboss/core/eval";
import { loadCliApplication } from "../cli/cli-application.js";
import { loadOptions, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";

/** A judge's fixture files: what `eval review --judge` and `eval approve --judge` read (#871). */

export const KINDS = Object.values(JudgeFixtureKind);

/**
 * A text safe to print: every control (`Cc`), format (`Cf`: bidi overrides U+202A–202E and U+2066–2069,
 * zero-width U+200B–200F, U+FEFF, U+061C, …) and line or paragraph separator (`Zl`, `Zp`) character is
 * shown as a visible `\u{…}`, so a draft can neither steer the terminal nor hide or reorder what it says.
 */
export const printable = (text: string): string =>
  text.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
  );

/** The parts of a judge's surface that differ, other than its fixtures: what a fixtures approval must not sign. */
export function otherChangedParts(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): readonly string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => key !== "fixtures" && before[key] !== after[key],
  );
}

export interface JudgeFiles {
  readonly fixtures: string;
  readonly drafts: string;
}

/** Where a judge's files are: beside the first suite of the application that names the judge. */
export async function filesOf(context: CommandContext, judge: string): Promise<JudgeFiles> {
  const loaded = await loadCliApplication(context);
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  for (const one of found) {
    const meta = checkEvalSuite(loaded.application, one.suite);
    if (modelJudgesOf(meta).some((judged) => judged.meta.name === judge)) {
      const dir = join(dirname(one.file), "judges");
      return {
        fixtures: join(dir, `${judge}.fixtures.jsonl`),
        drafts: join(dir, `${judge}.fixture-drafts.jsonl`),
      };
    }
  }
  throw usageError(
    "eval review",
    "usage.option-value",
    `no model judge named "${judge}" in the project's suites`,
  );
}

export const textOfFile = (file: string): string =>
  existsSync(file) ? readFileSync(file, "utf8") : "";

/** The fixtures of a file with the line each was read from; an unreadable file is a project error. */
export function readLines(
  file: string,
): { readonly fixture: JudgeFixture; readonly line: string }[] {
  const text = textOfFile(file);
  const read = readJudgeFixtures(text);
  if (read.kind === "invalid")
    throw new CliError(
      "language",
      "eval.judge-fixtures-invalid",
      `${file} is not a fixtures file: line ${String(read.line)}: ${read.reason}`,
    );
  const lines = text.split("\n").filter((one) => one.trim() !== "");
  // a line for every fixture: the reader skips the blank lines and so does the filter above
  return read.fixtures.map((fixture, index) => ({ fixture, line: String(lines[index]) }));
}

export const countsOf = (fixtures: readonly JudgeFixture[]): Record<string, number> =>
  Object.fromEntries(
    KINDS.map((kind) => [kind, fixtures.filter((one) => one.kind === kind).length]),
  );

type Line = ReturnType<typeof readLines>[number];

/** The drafts the ids name, and the fixtures already approved; an unknown id or one already approved is a usage error. */
export function chosenOf(
  judge: string,
  ids: readonly string[],
  files: JudgeFiles,
  drafts: readonly Line[],
): { readonly chosen: readonly Line[]; readonly kept: readonly Line[] } {
  const missing = ids.filter((id) => !drafts.some((one) => one.fixture.id === id));
  if (missing.length > 0)
    throw usageError(
      "eval approve",
      "usage.option-value",
      `no draft with the id ${missing.join(", ")} for ${judge}`,
    );
  const chosen = drafts.filter((one) => ids.includes(one.fixture.id));
  const kept = readLines(files.fixtures);
  const clash = chosen.find((one) => kept.some((have) => have.fixture.id === one.fixture.id));
  if (clash !== undefined)
    throw usageError(
      "eval approve",
      "usage.option-value",
      `a fixture ${clash.fixture.id} is already approved for ${judge}`,
    );
  return { chosen, kept };
}

/** The digest of the draft lines as the file keeps them: what is shown is what is signed, byte for byte. */
export const digestOfLines = (lines: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify(lines)).digest("hex");

/**
 * Every field of a draft, each escaped with `printable()`: what an approver reads before a key touch.
 * Nothing is cut short and nothing is left out — the signature covers all of it.
 */
export function describeDraft(fixture: JudgeFixture, line: string): readonly string[] {
  const field = (name: string, value: unknown): string => {
    const json = typeof value === "string" ? value : (JSON.stringify(value) as string | undefined);
    return `    ${name}: ${printable(String(json))}`;
  };
  return [
    `  fixture ${printable(fixture.id)}  (sha256 ${digestOfLines([line]).slice(0, 16)})`,
    field("kind", fixture.kind),
    field("finish", fixture.finish),
    field("task", fixture.task),
    field("output", fixture.output),
    field("toolCalls", fixture.toolCalls ?? []),
    field("retrievals", fixture.retrievals ?? []),
    field("history", fixture.history ?? []),
    field("tenant", fixture.tenant ?? null),
    field("execution", fixture.execution ?? null),
    field("note", fixture.note ?? ""),
  ];
}

/**
 * Whether the fixtures already in the file are the ones the judge's signature covers: their `fixtures`
 * part equals the signed one — or, for a judge with no fixtures file yet, there are none. What is kept is
 * written and signed again with the new drafts, so it must not have changed since it was signed.
 */
export function keptMatchesSigned(keptText: string, signedPart: string | undefined): boolean {
  return keptText === ""
    ? signedPart === undefined || signedPart === judgeFixturesPartOf("")
    : judgeFixturesPartOf(keptText) === signedPart;
}
