import { posix } from "node:path";
import {
  cassetteFilesUnder,
  INTENT_CHANGES_DIR,
  INTENT_FILE_SUFFIX,
  itemIdOf,
} from "@agboss/core/internal";
import { isScalar, isSeq, parseDocument } from "yaml";
import { CliError } from "../cli/errors.js";
import { canonicalPrettyJson } from "./canonical-json.js";
import { ledgerItemsOf } from "./ledger.js";
import { safeWalk } from "./safe-fs.js";
import type { VirtualWorkspace } from "./virtual-workspace.js";

export { ledgerItemsOf };

/**
 * What a rename leaves besides code (#1625): VCR cassettes and intent change files. Fails closed on corrupt ledger
 * lines, corrupt cassettes, and symlinks before any write. Cassettes are written in direct RFC 8785 canonical order.
 */

const toPosix = (path: string): string => path.split("\\").join("/");

export interface CassetteRename {
  readonly renamed: readonly string[];
  readonly stale: readonly string[];
}

interface ParsedCassette {
  interactions?: { component?: string; reply?: { tool_calls?: readonly { name?: unknown }[] } }[];
}

const callsToolNamed = (reply: ParsedCassette["interactions"], oldName: string): boolean =>
  (reply ?? []).some(
    (one) =>
      one.component !== oldName &&
      Array.isArray(one.reply?.tool_calls) &&
      one.reply.tool_calls.some(
        (call: unknown) =>
          typeof call === "object" && call !== null && Reflect.get(call, "name") === oldName,
      ),
  );

function readCassette(workspace: VirtualWorkspace, path: string): ParsedCassette | undefined {
  const text = workspace.read(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as ParsedCassette;
  } catch {
    throw new CliError(
      "usage",
      "refactor.cassette-invalid",
      `${path} is not valid JSON: nothing was written`,
    );
  }
}

/** Renames `interaction.component` in every cassette; refuses corrupt cassettes; flags `tool_calls[].name`. */
export function renameInCassettes(
  workspace: VirtualWorkspace,
  oldName: string,
  newName: string,
): CassetteRename {
  const renamed: string[] = [];
  const stale: string[] = [];
  for (const file of cassetteFilesUnder(workspace.root)) {
    const path = toPosix(posix.relative(toPosix(workspace.root), toPosix(file)));
    const parsed = readCassette(workspace, path);
    if (parsed === undefined) continue;
    const own = (parsed.interactions ?? []).filter((one) => one.component === oldName);
    if (callsToolNamed(parsed.interactions, oldName)) stale.push(path);
    if (own.length === 0) continue;
    for (const one of own) one.component = newName;
    workspace.write(path, canonicalPrettyJson(parsed));
    renamed.push(path);
  }
  return { renamed, stale };
}

/** Cassette and intent files referencing `name` when disambiguation is ambiguous (left untouched for manual review). */
export function ambiguousDataOf(workspace: VirtualWorkspace, name: string): readonly string[] {
  const found: string[] = [];
  for (const file of cassetteFilesUnder(workspace.root)) {
    const path = toPosix(posix.relative(toPosix(workspace.root), toPosix(file)));
    const parsed = readCassette(workspace, path);
    if (
      parsed !== undefined &&
      ((parsed.interactions ?? []).some((one) => one.component === name) ||
        callsToolNamed(parsed.interactions, name))
    )
      found.push(path);
  }
  for (const path of safeWalk(workspace.root, INTENT_CHANGES_DIR)) {
    if (path.endsWith(INTENT_FILE_SUFFIX) && scopesTo(workspace.read(path) ?? "", name))
      found.push(path);
  }
  return found.sort();
}

export interface IntentRename {
  readonly updated: readonly string[];
  readonly signed: readonly string[];
}

function scopesTo(text: string, name: string): boolean {
  const nodes = parseDocument(text).getIn(["scope", "nodes"], true);
  return isSeq(nodes) && nodes.items.some((item) => isScalar(item) && item.value === name);
}

function intentItemOf(path: string): string {
  const parts = path.split("/");
  const id = (parts.pop() ?? "").slice(0, -INTENT_FILE_SUFFIX.length);
  return itemIdOf.intentChange(parts.pop() ?? "", id);
}

function withNodeRenamed(text: string, old: string, now: string): string {
  const document = parseDocument(text);
  const nodes = document.getIn(["scope", "nodes"], true);
  if (isSeq(nodes))
    for (const item of nodes.items) if (isScalar(item) && item.value === old) item.value = now;
  return document.toString();
}

export function signedIntentIdsOf(workspace: VirtualWorkspace, name: string): readonly string[] {
  const ledger = ledgerItemsOf(workspace.root);
  return safeWalk(workspace.root, INTENT_CHANGES_DIR)
    .filter(
      (path) => path.endsWith(INTENT_FILE_SUFFIX) && scopesTo(workspace.read(path) ?? "", name),
    )
    .map(intentItemOf)
    .filter((itemId) => ledger.has(itemId));
}

export function renameInIntents(
  workspace: VirtualWorkspace,
  oldName: string,
  newName: string,
): IntentRename {
  const ledger = ledgerItemsOf(workspace.root);
  const updated: string[] = [];
  const signed: string[] = [];
  const paths = safeWalk(workspace.root, INTENT_CHANGES_DIR).filter(
    (path) => path.endsWith(INTENT_FILE_SUFFIX) && scopesTo(workspace.read(path) ?? "", oldName),
  );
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

export function moveWorkflowIntents(
  workspace: VirtualWorkspace,
  oldName: string,
  newName: string,
): { readonly moved: readonly string[]; readonly signed: readonly string[] } {
  const ledger = ledgerItemsOf(workspace.root);
  const moved: string[] = [];
  const signed: string[] = [];
  for (const path of safeWalk(workspace.root, `${INTENT_CHANGES_DIR}/${oldName}`)) {
    if (!path.endsWith(INTENT_FILE_SUFFIX)) continue;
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
