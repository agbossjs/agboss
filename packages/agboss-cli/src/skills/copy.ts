import { join } from "node:path";
import type { LinkOps } from "./link.js";
import {
  assertCarryable,
  carryOver,
  legacyOf,
  legacyPlanOf,
  linkedLegacyWarning,
  removeLegacy,
  type Legacy,
  type LegacyPlan,
} from "./migrate.js";
import { readManifest, type SkillsManifest } from "./manifest.js";
import { ownLinksOf } from "./own-links.js";
import { planSync, type PlanSource, type SyncPlan } from "./plan.js";
import { replaceSkillsFolder, type KeptFile, type ReplaceOps } from "./replace.js";
import type { SkillFile } from "./source.js";
import {
  claudeLinkOf,
  skillFolderOf,
  SkillsSyncStatus,
  SkillsWarningCode,
  type SkillSyncResult,
  type SkillsWarning,
} from "./status.js";
import { keptWarnings, planWarnings } from "./warnings.js";

/**
 * Writing the copy `.agents/skills/<name>/` (#305, #999), and moving a 0.1.x folder into it (#983).
 * One skill at a time; the project's sync lock is held by the caller across all of them.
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
    status: plan.status,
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

/** What writing the copy (and moving the old folder) did. */
export interface CopyOutcome {
  readonly result: SkillSyncResult;
  readonly warnings: readonly SkillsWarning[];
  /** The old `.claude/skills/<name>/` could not be removed: no link until the next run. */
  readonly isMoveOpen: boolean;
}

const keptOf = (target: string, paths: readonly string[]): KeptFile[] =>
  paths.map((path) => ({ from: join(target, path), path }));

/** True when the plan writes nothing: the folder is current, or a newer one is kept. */
const isUnchanged = (plan: SyncPlan): boolean =>
  plan.status === SkillsSyncStatus.Current || plan.status === SkillsSyncStatus.Preserved;

/** The copy of a project with no 0.1.x folder to move: written when it differs from the source. */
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
      isMoveOpen: false,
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
    isMoveOpen: false,
  };
}

/** The result of a fresh move: the old folder's plan, every file written. */
function movedResultOf(old: LegacyPlan, copy: SkillCopy, previous: string): SkillSyncResult {
  const status =
    old.plan.status === SkillsSyncStatus.Current ? SkillsSyncStatus.Installed : old.plan.status;
  const written = copy.files.map((file) => file.path);
  return {
    ...resultOf({ ...old.plan, status, written }, copy, undefined),
    ...(previous === copy.source.version ? {} : { previous }),
  };
}

/**
 * Moves a managed 0.1.x `.claude/skills/<name>/` into the copy. A fresh move writes the copy from
 * the old folder's plan; an interrupted one (the copy has a manifest) lets `.agents` win and only
 * carries over the old folder's own files. The old folder goes last.
 */
function moveLegacy(
  root: string,
  target: string,
  legacy: Extract<Legacy, { kind: "managed" }>,
  copy: SkillCopy,
  replace: ReplaceOps,
): CopyOutcome {
  const { name, files, source } = copy;
  const manifest = readManifest(target);
  const plan = planSync(target, manifest, files, source);
  const old = legacyPlanOf(root, name, legacy, files, source);
  const links = ownLinksOf(
    root,
    name,
    files.map((file) => file.path),
  );
  const own = [...keptOf(target, plan.unmanaged), ...links.kept];
  let carried: readonly SkillsWarning[] = [];
  if (manifest === undefined) {
    const kept = [...old.kept, ...own.filter((k) => !old.kept.some((o) => o.path === k.path))];
    replaceSkillsFolder(target, files, source, kept, replace);
  } else {
    assertCarryable(target, name, old.kept);
    if (!isUnchanged(plan)) replaceSkillsFolder(target, files, source, own, replace);
    carried = carryOver(root, name, target, old.kept);
  }
  const removal = removeLegacy(legacy.folder, name, replace);
  const isMoved = removal.some((warning) => warning.code === SkillsWarningCode.Moved);
  const base =
    manifest === undefined
      ? movedResultOf(old, copy, legacy.manifest.version)
      : resultOf(plan, copy, manifest);
  const isRewritten = manifest !== undefined && !isUnchanged(plan);
  return {
    result: isMoved ? { ...base, moved: { from: claudeLinkOf(name) } } : base,
    warnings: [
      ...(isRewritten ? planWarnings(plan, name, source.version) : []),
      ...(isRewritten || manifest === undefined ? links.warnings : []),
      ...carried,
      ...old.warnings,
      ...planWarnings(old.plan, name, source.version),
      ...removal,
    ],
    isMoveOpen: !isMoved,
  };
}

/** Makes the copy of one skill equal to the source; a 0.1.x folder at the old path is moved into it. */
export function syncCopy(
  root: string,
  copy: SkillCopy,
  deps: { readonly link: LinkOps; readonly replace: ReplaceOps },
): CopyOutcome {
  const target = join(root, skillFolderOf(copy.name));
  const legacy = legacyOf(root, copy.name, deps.link);
  if (legacy.kind === "managed") return moveLegacy(root, target, legacy, copy, deps.replace);
  const outcome = syncInPlace(root, target, copy, deps.replace);
  if (legacy.kind !== "linked") return outcome;
  // only the move is refused: the copy is synced, the link step waits for the move
  return {
    ...outcome,
    warnings: [...outcome.warnings, linkedLegacyWarning(legacy.parent, copy.name)],
    isMoveOpen: true,
  };
}
