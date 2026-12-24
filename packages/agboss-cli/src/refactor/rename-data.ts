import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  cassetteFilesUnder,
  INTENT_CHANGES_DIR,
  INTENT_FILE_SUFFIX,
  itemIdOf,
  stableJson,
} from "@agboss/core/internal";
import { isScalar, isSeq, parseDocument } from "yaml";
import type { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * What a rename leaves besides code (#1625): the VCR cassettes that hold the component's interactions, and the intent
 * change files that scope to it. A cassette's `component` is renamed (its recorded replies, which are the model's
 * words, never); a DRAFT intent file's `scope.nodes` is renamed; a SIGNED intent file and `eval/approvals.jsonl`
 * are never edited (ADR-0038): the signed items the rename leaves stale are listed with the command that re-reviews them.
 */

const posix = (path: string): string => path.split("\\").join("/");

/** The signed item ids in `eval/approvals.jsonl`, matched exactly by line (never substring). */
export function ledgerItemsOf(root: string): ReadonlySet<string> {
  const file = join(root, "eval/approvals.jsonl");
  if (!existsSync(file)) return new Set();
  const items = new Set<string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      const parsed = JSON.parse(trimmed) as { readonly item?: unknown };
      if (typeof parsed.item === "string") items.add(parsed.item);
    } catch {
      continue;
    }
  }
  return items;
}

export interface CassetteRename {
  readonly renamed: readonly string[];
  /** Cassettes that keep the old name inside a recorded reply (a tool the model called by name): re-record them. */
  readonly stale: readonly string[];
}

/** Renames `interaction.component` in every cassette under the root. */
export function renameInCassettes(
  workspace: VirtualWorkspace,
  oldName: string,
  newName: string,
): CassetteRename {
  const renamed: string[] = [];
  const stale: string[] = [];
  for (const file of cassetteFilesUnder(workspace.root)) {
    const path = posix(relative(workspace.root, file));
    const text = workspace.read(path);
    if (text === undefined) continue;
    let parsed: { interactions?: { component?: string; reply?: unknown }[] };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      continue;
    }
    const own = (parsed.interactions ?? []).filter((one) => one.component === oldName);
    const quoted = JSON.stringify(oldName);
    const inReplies = (parsed.interactions ?? []).some(
      (one) =>
        one.component !== oldName && JSON.stringify(one.reply ?? "").includes(`"name":${quoted}`),
    );
    if (inReplies) stale.push(path);
    if (own.length === 0) continue;
    for (const one of own) one.component = newName;
    workspace.write(path, `${JSON.stringify(JSON.parse(stableJson(parsed)), null, 2)}\n`);
    renamed.push(path);
  }
  return { renamed, stale };
}

export interface IntentRename {
  readonly updated: readonly string[];
  /** The ids of the signed intent changes that scope to the component: left as they are. */
  readonly signed: readonly string[];
}

const filesIn = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir).flatMap((name) =>
        statSync(join(dir, name)).isDirectory() ? filesIn(join(dir, name)) : [join(dir, name)],
      )
    : [];

/** Whether the draft intent file at `path` scopes to the node `name`: its `scope.nodes` list holds it. */
function scopesTo(text: string, name: string): boolean {
  const nodes = parseDocument(text).getIn(["scope", "nodes"], true);
  return isSeq(nodes) && nodes.items.some((item) => isScalar(item) && item.value === name);
}

/** The item id of the intent change file at `path`: `intent-change:<workflow>/<id>`. */
function intentItemOf(path: string): string {
  const parts = path.split("/");
  const id = (parts.pop() ?? "").slice(0, -INTENT_FILE_SUFFIX.length);
  return itemIdOf.intentChange(parts.pop() ?? "", id);
}

/** The text of an intent file with `old` in its `scope.nodes` replaced by `now`, the rest as written. */
function withNodeRenamed(text: string, old: string, now: string): string {
  const document = parseDocument(text);
  const nodes = document.getIn(["scope", "nodes"], true);
  if (isSeq(nodes))
    for (const item of nodes.items) if (isScalar(item) && item.value === old) item.value = now;
  return document.toString();
}

/** The signed intent-change item ids whose `scope.nodes` list `name` (never modifies any file). */
export function signedIntentIdsOf(workspace: VirtualWorkspace, name: string): readonly string[] {
  const ledger = ledgerItemsOf(workspace.root);
  return filesIn(join(workspace.root, INTENT_CHANGES_DIR))
    .filter((file) => file.endsWith(INTENT_FILE_SUFFIX))
    .map((file) => posix(relative(workspace.root, file)))
    .filter((path) => scopesTo(workspace.read(path) ?? "", name))
    .map(intentItemOf)
    .filter((itemId) => ledger.has(itemId));
}

/** Renames the node in every unsigned intent change file; lists the signed ones. */
export function renameInIntents(
  workspace: VirtualWorkspace,
  oldName: string,
  newName: string,
): IntentRename {
  const ledger = ledgerItemsOf(workspace.root);
  const updated: string[] = [];
  const signed: string[] = [];
  const paths = filesIn(join(workspace.root, INTENT_CHANGES_DIR))
    .filter((file) => file.endsWith(INTENT_FILE_SUFFIX))
    .map((file) => posix(relative(workspace.root, file)))
    .filter((path) => scopesTo(workspace.read(path) ?? "", oldName));
  for (const path of paths) {
    const itemId = intentItemOf(path);
    if (ledger.has(itemId)) signed.push(itemId);
    else {
      workspace.write(path, withNodeRenamed(workspace.read(path) ?? "", oldName, newName));
      updated.push(path);
    }
  }
  return { updated, signed };
}

/** The signed items of the ledger that name a suite or case this rename edited (its source text changed): their digests move. */
export function staleApprovalsOf(
  workspace: VirtualWorkspace,
  editedSuites: readonly string[],
  signedIntents: readonly string[],
): readonly string[] {
  const ledger = ledgerItemsOf(workspace.root);
  const ids = new Set<string>(signedIntents);
  for (const file of editedSuites) {
    const text = workspace.read(file) ?? "";
    const names = [...text.matchAll(/\bname:\s*["']([^"']+)["']/gu)].map((match) => match[1] ?? "");
    const [suite, ...cases] = names;
    if (suite === undefined) continue;
    for (const id of [
      itemIdOf.suitePolicy(suite),
      ...cases.map((one) => itemIdOf.case(suite, one)),
    ])
      if (ledger.has(id)) ids.add(id);
  }
  return [...ids].sort();
}

/** A renamed workflow's unsigned intent files move to the folder of its new name (the folder is the workflow's id); signed ones stay. */
export function moveWorkflowIntents(
  workspace: VirtualWorkspace,
  oldName: string,
  newName: string,
): { readonly moved: readonly string[]; readonly signed: readonly string[] } {
  const ledger = ledgerItemsOf(workspace.root);
  const moved: string[] = [];
  const signed: string[] = [];
  for (const file of filesIn(join(workspace.root, INTENT_CHANGES_DIR, oldName))) {
    if (!file.endsWith(INTENT_FILE_SUFFIX)) continue;
    const path = posix(relative(workspace.root, file));
    const id = (path.split("/").pop() ?? "").slice(0, -INTENT_FILE_SUFFIX.length);
    const itemId = itemIdOf.intentChange(oldName, id);
    if (ledger.has(itemId)) {
      signed.push(itemId);
      continue;
    }
    workspace.move(
      path,
      `${INTENT_CHANGES_DIR}/${newName}/${id}${INTENT_FILE_SUFFIX}`,
      workspace.read(path) ?? "",
    );
    moved.push(path);
  }
  return { moved, signed };
}
