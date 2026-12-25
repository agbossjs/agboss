import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyWorkspace } from "../refactor/transaction.js";
import { VirtualWorkspace } from "../refactor/virtual-workspace.js";
import { ScaffoldConflictError, ScaffoldError } from "./errors.js";
import { formatFiles } from "./format.js";
import { keepWiring } from "./keep-wiring.js";

export interface FileToWrite {
  /** relative to the project root */
  readonly path: string;
  readonly content: string;
  /** wirings left out because they are already there (#197): reported, never doubled */
  readonly skipped?: readonly string[];
  /** Written as is, never formatted (the project skills, whose hashes `agboss check` compares). */
  readonly isVerbatim?: boolean;
  /** The permission bits of the file when it is new (`0o600`: a secret is in it); one that exists keeps its own. */
  readonly mode?: number;
  /** A file of the person's own once it is there (`.env`): `--force` leaves it as it is, `--reset` too. */
  readonly isOwn?: boolean;
}

/** What a command changes: new files (must not exist) and existing files it rewires. */
export interface Changes {
  readonly create: readonly FileToWrite[];
  readonly modify: readonly FileToWrite[];
  /** Files to remove, relative to the project root (`generate openapi --sync` drops what its document dropped). */
  readonly delete?: readonly string[];
  /** What the command tells besides the files: the `result` of its envelope. */
  readonly report?: Readonly<Record<string, unknown>>;
}

export interface ApplyOptions {
  /**
   * Regenerate files that exist: the wiring already in them is kept (#237), wiring the plan would add
   * again is left out (reported as skipped).
   */
  readonly force?: boolean | undefined;
  /** With `force`: overwrite existing files as generated, dropping the wiring in them. */
  readonly reset?: boolean | undefined;
}

/** What was written; `skipped`: wirings already there, `kept`: wiring kept in regenerated files. */
export interface Applied {
  readonly created: string[];
  readonly modified: string[];
  readonly deleted: string[];
  readonly skipped: string[];
  readonly kept: string[];
}

export const skippedOf = (changes: Changes): string[] =>
  [...changes.create, ...changes.modify].flatMap((file) => file.skipped ?? []);

const FORCE_HINT = " — rerun with --force to regenerate the files and keep the existing wiring";

/** Files that exist or wiring that is there → a conflict, unless `force`. */
function conflicts(root: string, changes: Changes, force: boolean): void {
  const clashes = changes.create
    .filter((file) => existsSync(join(root, file.path)))
    .map((file) => file.path);
  const wired = skippedOf(changes);
  if (force || (clashes.length === 0 && wired.length === 0)) return;
  const parts = [
    ...(clashes.length === 0 ? [] : [`Already exists: ${clashes.join(", ")}`]),
    ...(wired.length === 0 ? [] : [`Already wired: ${wired.join("; ")}`]),
  ];
  throw new ScaffoldConflictError(`${parts.join(". ")}. Nothing was written${FORCE_HINT}`);
}

/** `--force` without `--reset`: a new file that exists keeps the wiring the old one has (#237). */
function keepingWiring(root: string, changes: Changes, options: ApplyOptions) {
  if (options.force !== true || options.reset === true) return { changes, kept: [] };
  const results = changes.create.map((file) => {
    const target = join(root, file.path);
    return existsSync(target)
      ? keepWiring(readFileSync(target, "utf8"), file)
      : { file, kept: [] as readonly string[] };
  });
  return {
    changes: { ...changes, create: results.map((r) => r.file) },
    kept: results.flatMap((r) => r.kept),
  };
}

const unchanged = (root: string, file: FileToWrite): boolean =>
  existsSync(join(root, file.path)) && readFileSync(join(root, file.path), "utf8") === file.content;

/**
 * All or nothing: any new file that already exists, or any wiring already there, → an error and
 * nothing is written (AC3), unless `force` — then existing files are regenerated keeping their wiring
 * (or refused when it cannot be kept), unless `reset` too. Written files are formatted with prettier.
 */
export async function apply(
  root: string,
  planned: Changes,
  options: ApplyOptions = {},
): Promise<Applied> {
  conflicts(root, planned, options.force === true);
  const own = planned.create.filter(
    (file) => file.isOwn === true && existsSync(join(root, file.path)),
  );
  const { changes, kept } = keepingWiring(
    root,
    { ...planned, create: planned.create.filter((file) => !own.includes(file)) },
    options,
  );
  const missing = changes.modify
    .filter((file) => !existsSync(join(root, file.path)))
    .map((file) => file.path);
  if (missing.length > 0)
    throw new ScaffoldError(`Not found, nothing was written: ${missing.join(", ")}`);
  const formatted = await formatFiles(root, [...changes.create, ...changes.modify]);
  const created = formatted.slice(0, changes.create.length);
  const modified = formatted.slice(changes.create.length).filter((f) => !unchanged(root, f));
  // all or nothing: every file is written beside its place first and moved in, and a failure puts them all back
  const workspace = new VirtualWorkspace(root);
  for (const file of [...created, ...modified]) workspace.write(file.path, file.content, file.mode);
  const deleted = (changes.delete ?? []).filter((path) => existsSync(join(root, path)));
  for (const path of deleted) workspace.delete(path);
  applyWorkspace(workspace);
  return {
    created: created.map((file) => file.path),
    modified: modified.map((file) => file.path),
    deleted,
    skipped: skippedOf(changes),
    kept: [...kept, ...own.map((file) => `${file.path}: left as it is`)],
  };
}

/** `apply`, answering every path it wrote. */
export async function applyChanges(
  root: string,
  changes: Changes,
  options: ApplyOptions = {},
): Promise<string[]> {
  const applied = await apply(root, changes, options);
  return [...applied.created, ...applied.modified];
}
