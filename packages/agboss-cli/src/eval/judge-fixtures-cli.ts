import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ChangeKind, ItemState, judgeFixturesPartOf, type ItemToSign } from "@agboss/core/internal";
import { blank, commandLineOf } from "../cli/command-line.js";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { signedSourceOf } from "./source-digest/sourced.js";
import { analyse, requireHuman, requireRegistry, signAndAppend } from "./approve-analysis.js";
import { listFlag } from "./item-flags.js";
import {
  chosenOf,
  countsOf,
  describeDraft,
  digestOfLines,
  filesOf,
  keptMatchesSigned,
  otherChangedParts,
  printable,
  readLines,
  textOfFile,
  type JudgeFiles,
} from "./judge-fixtures-files.js";

/**
 * A judge's fixtures on their way to a signature (#871, #1467): `seed-judge` writes drafts to
 * `eval-suites/judges/<judge>.fixture-drafts.jsonl`, outside the judge's surface, so a draft changes
 * nothing that is signed. `eval approve --judge <J> --fixture <ids>` moves the chosen drafts into
 * `<J>.fixtures.jsonl` — which the judge's surface hashes — and signs the judge item in the same
 * batch. It signs only the fixtures: the judge must already be approved, and any other changed part
 * stops the command. If the signature cannot be made, both files are put back.
 */

/** `agboss eval review --judge <J> --list [--json]`: the approved fixtures and the drafts waiting. */
export async function reviewJudgeCommand(context: CommandContext): Promise<CommandOutcome> {
  const judge = textOption(context.values, "judge") ?? "";
  if (!flagOption(context.values, "list"))
    throw usageError(
      "eval review",
      "usage.option-value",
      "--judge needs --list: agboss eval review --judge <J> --list",
    );
  const files = await filesOf(context, judge);
  const approved = readLines(files.fixtures).map((one) => one.fixture);
  const drafts = readLines(files.drafts).map((one) => one.fixture);
  context.say(
    `${printable(judge)}: ${JSON.stringify(countsOf(approved))} in ${printable(files.fixtures)}`,
  );
  context.say(`${String(drafts.length)} drafts waiting in ${printable(files.drafts)}:`);
  for (const draft of drafts)
    context.say(
      `  ${printable(draft.id)}  ${printable(draft.kind)}${draft.note === undefined ? "" : `  — ${printable(draft.note)}`}`,
    );
  return {
    result: {
      judge,
      approved: countsOf(approved),
      drafts: drafts.map(({ id, kind, note }) => ({ id, kind, note: note ?? null })),
    },
  };
}

/** Puts a file back as it was: its old text, or no file where there was none. */
function restore(file: string, text: string, existed: boolean): void {
  if (existed) writeFileSync(file, text);
  else rmSync(file, { force: true });
}

/** Signs the judge item in its new form and appends the batch. */
async function signJudge(
  context: CommandContext,
  what: {
    readonly judge: string;
    readonly ids: readonly string[];
    readonly registry: ReturnType<typeof requireRegistry>;
    readonly files: JudgeFiles;
    readonly before: Readonly<Record<string, string>>;
    /** The `fixtures` part of the file this command wrote — the text the approver was shown. */
    readonly writtenPart: string;
  },
): Promise<CommandOutcome> {
  const { judge, ids, registry, files, before, writtenPart } = what;
  const found = await analyse(context);
  const surface = found.surfaces.get(`judge:${judge}`);
  const status = found.statuses.find((one) => one.itemId === `judge:${judge}`);
  if (surface === undefined || status === undefined)
    throw new CliError("language", "eval.surface-uncanonical", `no surface for judge ${judge}`);
  if (surface.parts.fixtures !== writtenPart)
    throw new CliError(
      "conflict",
      "eval.fixtures-changed-after-review",
      `the fixtures of judge ${printable(judge)} are not what was shown for approval: the file changed while the approval was prepared — nothing was signed`,
    );
  const others = otherChangedParts(before, surface.parts);
  if (others.length > 0)
    throw new CliError(
      "conflict",
      "eval.surface-changed",
      `judge ${printable(judge)} changed in more than its fixtures while they were approved (${others.join(", ")}) — nothing was signed`,
    );
  const item: ItemToSign = {
    itemId: surface.itemId,
    itemKind: surface.kind,
    surfaceHash: surface.hash,
    ...signedSourceOf(surface, found.sourceProblems),
    parts: surface.parts,
    previous: status.heads,
    changeKind: ChangeKind.Calibration,
    reason: `fixtures approved: ${ids.join(", ")}`,
  };
  const batchId = signAndAppend(context, found, registry, [item], "eval approve");
  context.say(
    `approved ${String(ids.length)} fixtures of ${judge}, batch ${batchId} → ${found.trust.paths.ledger}`,
  );
  return {
    result: { judge, approved: ids, batchId },
    modified: [found.trust.paths.ledger, files.fixtures, files.drafts],
  };
}

const linesOf = (rows: readonly { readonly line: string }[]): string =>
  rows.length === 0 ? "" : `${rows.map((one) => one.line).join("\n")}\n`;

/** The judge's surface parts as they are signed; a judge that is not approved as it is stops a fixtures approval. */
function requireApprovedJudge(
  found: Awaited<ReturnType<typeof analyse>>,
  judge: string,
): Readonly<Record<string, string>> {
  const was = found.statuses.find((one) => one.itemId === `judge:${judge}`);
  if (was?.state !== ItemState.Approved)
    throw usageError(
      "eval approve",
      "usage.option-value",
      `judge ${printable(judge)} is ${was?.state ?? "unknown"}, not approved: its prompt, model, code or settings changed (or it was never signed) — agboss eval review shows what waits; sign the judge with agboss eval approve --item judge:${printable(judge)} before approving fixtures, so a fixtures approval signs nothing else`,
    );
  return found.surfaces.get(`judge:${judge}`)?.parts ?? {};
}

/** The fixtures already approved are written and signed again: they must be the signed ones. */
function requireKeptSigned(judge: string, keptText: string, signedPart: string | undefined): void {
  if (!keptMatchesSigned(keptText, signedPart))
    throw new CliError(
      "conflict",
      "eval.fixtures-changed-after-review",
      `the approved fixtures of judge ${printable(judge)} are not the ones its signature covers — the file was edited after it was signed: nothing was written or signed`,
    );
}

/**
 * The approver reads every chosen draft in full before any key touch, and the approval is bound to what
 * was shown: the drafts are read again after the display and a changed byte stops the command.
 */
function showAndBind(
  context: CommandContext,
  what: {
    readonly judge: string;
    readonly ids: readonly string[];
    readonly files: JudgeFiles;
    readonly chosen: readonly ReturnType<typeof readLines>[number][];
  },
): void {
  const { judge, ids, files, chosen } = what;
  context.say(`${String(chosen.length)} drafts of ${printable(judge)} to approve, shown in full:`);
  for (const one of chosen)
    for (const row of describeDraft(one.fixture, one.line)) context.say(row);
  const shown = digestOfLines(chosen.map((one) => one.line));
  const again = chosenOf(judge, ids, files, readLines(files.drafts)).chosen;
  if (digestOfLines(again.map((one) => one.line)) !== shown)
    throw new CliError(
      "conflict",
      "eval.fixtures-changed-after-review",
      `the drafts of judge ${printable(judge)} changed after they were shown — nothing was signed; run the command again to read them`,
    );
}

/** `agboss eval approve --judge <J> --fixture <id,…> --key <path>`: the chosen drafts become fixtures, signed with the judge. */
export async function approveJudgeFixturesCommand(
  context: CommandContext,
): Promise<CommandOutcome> {
  const judge = textOption(context.values, "judge") ?? "";
  const ids = listFlag(context, "fixture");
  if (ids.length === 0)
    throw usageError(
      "eval approve",
      "usage.missing-argument",
      "--judge needs --fixture <id,…>: the drafts to approve",
    );
  const files = await filesOf(context, judge);
  const first = await analyse(context);
  const registry = requireRegistry(first.trust, "eval approve");
  requireHuman(
    context,
    first.trust,
    "eval approve",
    commandLineOf("eval approve", [
      ["judge", judge],
      ["fixture", ids.join(",")],
      ["key", blank("<your hardware key>")],
    ]),
  );
  const partsBefore = requireApprovedJudge(first, judge);
  const drafts = readLines(files.drafts);
  const { chosen, kept } = chosenOf(judge, ids, files, drafts);
  const before = { fixtures: textOfFile(files.fixtures), drafts: textOfFile(files.drafts) };
  showAndBind(context, { judge, ids, files, chosen });
  requireKeptSigned(judge, linesOf(kept), partsBefore.fixtures);
  const existed = existsSync(files.fixtures);
  mkdirSync(dirname(files.fixtures), { recursive: true });
  const written = linesOf([...kept, ...chosen]);
  writeFileSync(files.fixtures, written);
  writeFileSync(files.drafts, linesOf(drafts.filter((one) => !ids.includes(one.fixture.id))));
  try {
    return await signJudge(context, {
      judge,
      ids,
      registry,
      files,
      before: partsBefore,
      writtenPart: judgeFixturesPartOf(written),
    });
  } catch (error) {
    writeFileSync(files.drafts, before.drafts);
    restore(files.fixtures, before.fixtures, existed);
    throw error;
  }
}
