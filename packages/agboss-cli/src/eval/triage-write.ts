import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { INTENT_CHANGES_DIR } from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";

/**
 * Where `agboss eval triage` may write (#1558): only a file under `eval-suites/intent-changes/` of the project. A workflow
 * name comes from a run file, so it is checked before it is a path, and the path is checked again — lexically and through
 * the real folders — before a byte is written: a name with `..`, an absolute path or a symbolic link out of the project
 * fails closed, and never reaches `gates.yaml`, the signers, the ledger or `.git`.
 */

/** The workflow names a run may carry as a folder: kebab-case, no separator, no dot. */
const WORKFLOW_NAME = /^[a-z0-9][a-z0-9-]{0,127}$/u;

const refused = (what: string): CliError =>
  new CliError(
    "usage",
    "eval.triage-path-refused",
    `agboss eval triage: ${what}: a draft is written under ${INTENT_CHANGES_DIR}/<workflow>/ of the project and nowhere else`,
  );

/** Refuses a workflow name that is not a folder name. */
export function requireWorkflowFolder(name: string): void {
  if (!WORKFLOW_NAME.test(name))
    throw refused("the run names a workflow that is not a folder name");
}

/** Whether `child` is `parent` or lies under it. */
const inside = (parent: string, child: string): boolean => {
  const found = relative(parent, child);
  return !found.startsWith("..") && !isAbsolute(found);
};

/** Whether something is there, a link that leads nowhere included. */
const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * The nearest part of `path` that is there: a link that leads nowhere is the part, and is refused when resolved. A walk
 * up the folders, never a loop: an existence check that is wrong never ends at the root (`dirname("/")` is `/`), and a
 * synchronous loop cannot be stopped from outside, while the call stack ends a recursion with a `RangeError`, refused.
 */
const existingAncestor = (path: string): string =>
  isThere(path) ? path : existingAncestor(dirname(path));

/** Where a path really leads; a link that leads nowhere is refused. */
function realOf(path: string, shown: string): string {
  try {
    return realpathSync(existingAncestor(path));
  } catch {
    throw refused(`${shown} leads nowhere`);
  }
}

/** Refuses a path that is not a file under the project's intent changes, by name or by where its folders really lead. */
export function requireIntentPath(root: string, path: string): string {
  const base = resolve(root, INTENT_CHANGES_DIR);
  const target = resolve(root, path);
  if (isAbsolute(path) || !inside(base, target) || target === base)
    throw refused(`${path} is not under ${INTENT_CHANGES_DIR}`);
  const realRoot = realpathSync(root);
  const real = realOf(dirname(target), path);
  const expected = join(realRoot, INTENT_CHANGES_DIR);
  // the folders that exist lead either into the intent changes, or along the way to them, and never out of the project
  if (!inside(realRoot, real) || !(inside(expected, real) || inside(real, expected)))
    throw refused(`${path} leads out of ${INTENT_CHANGES_DIR}`);
  if (isThere(target) && lstatSync(target).isSymbolicLink())
    throw refused(`${path} is a symbolic link`);
  return target;
}

/** Writes the drafts: every path is checked before the first byte. */
export function writeIntentFiles(
  root: string,
  files: readonly { readonly path: string; readonly text: string }[],
): void {
  const checked = files.map((one) => ({
    target: requireIntentPath(root, one.path),
    text: one.text,
  }));
  for (const { target, text } of checked) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}
