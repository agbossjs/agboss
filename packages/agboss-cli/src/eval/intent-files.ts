import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  INTENT_CHANGES_DIR,
  INTENT_FILE_SUFFIX,
  intentItemIdOf,
  intentFindings,
  intentSurfaceOf,
  ledgerFinding,
  LedgerCode,
  parseIntentChange,
  type CurrentIntent,
  type LedgerFinding,
  type Surface,
  type VerifiedLedger,
} from "@agboss/core/internal";

/**
 * The intent change files of a project (#1449): `eval-suites/intent-changes/<workflow>/<id>.intent.yaml`, one per
 * change. Each that reads is a protected item (its surface is everything the file says); each that does not read is a
 * problem the gate reports (`[eval.intent-invalid]`), never a silent skip.
 */

/** A file that does not read as an intent change. */
export interface IntentFileProblem {
  readonly file: string;
  readonly reason: string;
}

/** What the project's folder of intent changes holds. */
export interface IntentFiles {
  readonly intents: ReadonlyMap<string, CurrentIntent>;
  readonly surfaces: readonly Surface[];
  /** Where each item's file is, project-relative. */
  readonly files: ReadonlyMap<string, string>;
  readonly problems: readonly IntentFileProblem[];
}

const NONE: IntentFiles = { intents: new Map(), surfaces: [], files: new Map(), problems: [] };

const dirsOf = (dir: string): string[] =>
  readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isDirectory())
    .sort();

/** Reads every intent change file under the project's root. */
export function readIntentFiles(root: string): IntentFiles {
  const base = join(root, INTENT_CHANGES_DIR);
  if (!existsSync(base)) return NONE;
  const intents = new Map<string, CurrentIntent>();
  const surfaces: Surface[] = [];
  const files = new Map<string, string>();
  const problems: IntentFileProblem[] = [];
  for (const workflow of dirsOf(base))
    for (const name of readdirSync(join(base, workflow)).sort()) {
      const file = join(base, workflow, name);
      const shown = relative(root, file);
      if (!name.endsWith(INTENT_FILE_SUFFIX)) {
        problems.push({ file: shown, reason: `is not named <id>${INTENT_FILE_SUFFIX}` });
        continue;
      }
      const parsed = parseIntentChange(readFileSync(file, "utf8"), {
        workflow,
        id: name.slice(0, -INTENT_FILE_SUFFIX.length),
      });
      if (!parsed.ok) {
        problems.push({ file: shown, reason: parsed.reason });
        continue;
      }
      const surface = intentSurfaceOf(parsed.intent);
      const itemId = intentItemIdOf(parsed.intent);
      intents.set(itemId, { intent: parsed.intent, hash: surface.hash });
      surfaces.push(surface);
      files.set(itemId, shown);
    }
  return { intents, surfaces, files, problems };
}

/** What the intent changes say (#1449): the files that do not read, and the intent rules over the verified ledger. */
export function intentFindingsOf(
  files: IntentFiles,
  ledger: VerifiedLedger | undefined,
  fallbackNodes?: ReadonlyMap<string, readonly string[]>,
): readonly LedgerFinding[] {
  const unread = files.problems.map((one) =>
    ledgerFinding(LedgerCode.IntentInvalid, `${one.file} ${one.reason}`),
  );
  return ledger === undefined
    ? unread
    : [...unread, ...intentFindings({ ledger, intents: files.intents, fallbackNodes })];
}
