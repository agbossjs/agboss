import { join } from "node:path";
import { readManifest, type SkillsManifest } from "./manifest.js";
import { ownLinksOf } from "./own-links.js";
import { planSync, type PlanSource, type SyncPlan } from "./plan.js";
import { replaceSkillsFolder, type KeptFile, type ReplaceOps } from "./replace.js";
import type { SkillFile } from "./source.js";
import {
  skillFolderOf,
  SkillsSyncStatus,
  type SkillSyncResult,
  type SkillsWarning,
} from "./status.js";
import { keptWarnings, planWarnings } from "./warnings.js";

/**
 * Writing the copy `.agents/skills/<name>/` (#305, #999). One skill at a time; the project's sync
 * lock is held by the caller across all of them.
 */

/** What is synced: one skill of the bundle, its files, and the version and revision they are for. */
export interface SkillCopy {
  readonly name: string;
  readonly files: readonly SkillFile[];
  readonly source: PlanSource;
}

/** The result of a plan, as `--json` carries it. */
function resultOf(
  plan: SyncPlan,
  copy: SkillCopy,
  manifest: SkillsManifest | undefined,
): SkillSyncResult {
  const isKept = plan.status === SkillsSyncStatus.Preserved && manifest !== undefined;
  const version = isKept ? manifest.version : copy.source.version;
  return {
    name: copy.name,
    // a sync rewrote what `skills status` calls needs-sync
    status: plan.status === SkillsSyncStatus.NeedsSync ? SkillsSyncStatus.Updated : plan.status,
    version,
    revision: isKept ? manifest.revision : copy.source.revision,
    ...(manifest === undefined || manifest.version === version
      ? {}
      : { previous: manifest.version }),
    folder: skillFolderOf(copy.name),
    written: plan.written,
    removed: plan.removed,
  };
}

/** What writing the copy did. */
export interface CopyOutcome {
  readonly result: SkillSyncResult;
  readonly warnings: readonly SkillsWarning[];
}

const keptOf = (target: string, paths: readonly string[]): KeptFile[] =>
  paths.map((path) => ({ from: join(target, path), path }));

/** True when the plan writes nothing: the folder is current, or a newer one is kept. */
const isUnchanged = (plan: SyncPlan): boolean =>
  plan.status === SkillsSyncStatus.Current || plan.status === SkillsSyncStatus.Preserved;

/** The copy, written when it differs from the source. */
function syncInPlace(
  root: string,
  target: string,
  copy: SkillCopy,
  replace: ReplaceOps,
): CopyOutcome {
  const { name, files, source } = copy;
  const manifest = readManifest(target);
  const plan = planSync(target, manifest, files, source);
  const result = resultOf(plan, copy, manifest);
  if (isUnchanged(plan))
    return {
      result,
      warnings: manifest === undefined ? [] : keptWarnings(plan, name, manifest),
    };
  const links = ownLinksOf(
    root,
    name,
    files.map((file) => file.path),
  );
  const kept = [...keptOf(target, plan.unmanaged), ...links.kept];
  replaceSkillsFolder(target, files, source, kept, replace);
  return {
    result,
    warnings: [...planWarnings(plan, name, source.version), ...links.warnings],
  };
}

/** Makes the copy of one skill equal to the source. */
export function syncCopy(
  root: string,
  copy: SkillCopy,
  deps: { readonly replace: ReplaceOps },
): CopyOutcome {
  return syncInPlace(root, join(root, skillFolderOf(copy.name)), copy, deps.replace);
}
