import type { SkillsManifest } from "./manifest.js";
import { Kept, type SyncPlan } from "./plan.js";
import { skillFolderOf, SkillsWarningCode, type SkillsWarning } from "./status.js";
import { withRevision } from "./versions.js";

/** What a sync says about one skill folder (#305, #999): hand edits, the project's own files, a kept newer revision. */

/** The warnings of a plan that writes: hand edits replaced, the project's own files kept. */
export function planWarnings(plan: SyncPlan, name: string, version: string): SkillsWarning[] {
  return [
    ...plan.edited.map((path) => ({
      code: SkillsWarningCode.LocalEdit,
      message: `${skillFolderOf(name)}/${path} was edited — replaced by agboss ${version}'s; put project rules in AGENTS.md`,
    })),
    ...plan.unmanaged.map((path) => ({
      code: SkillsWarningCode.UnmanagedFile,
      message: `${skillFolderOf(name)}/${path} is not agboss's — kept; put project rules in AGENTS.md`,
    })),
  ];
}

/** What is said about a folder that is kept as it is, and why (#999). */
export function keptWarnings(
  plan: SyncPlan,
  name: string,
  manifest: SkillsManifest,
): SkillsWarning[] {
  const folder = skillFolderOf(name);
  const found = withRevision(manifest.version, manifest.revision);
  switch (plan.kept) {
    case Kept.Unverified:
      return [
        {
          code: SkillsWarningCode.Unverified,
          message: `${folder} is ${found}, a complete install with no file hashes — kept, but nothing vouches for it; reinstall it from its source, or remove the folder and run npx agboss skills sync for the bundled one`,
        },
      ];
    case Kept.Corrupt:
      return [
        {
          code: SkillsWarningCode.CorruptRevision,
          message: `${folder} is ${found} but ${plan.corrupt.join(", ")} no longer match${plan.corrupt.length === 1 ? "es" : ""} its hashes — kept untouched; remove ${folder} and run npx agboss skills sync to restore the bundled skill`,
        },
      ];
    case Kept.NewerThanCore:
      return [
        {
          code: SkillsWarningCode.NewerThanCore,
          message: `${folder} is for agboss ${manifest.version}, newer than the project's @agboss/core — kept; upgrade @agboss/core to ${manifest.version}, or remove the folder and run npx agboss skills sync for the bundled skill`,
        },
      ];
    case Kept.Verified:
    case undefined:
      return [];
    default: {
      const unknown: never = plan.kept;
      return unknown;
    }
  }
}
