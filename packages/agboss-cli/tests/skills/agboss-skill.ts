import {
  skillFilesOf,
  cliSkillsSource,
  type SkillFile,
  type SourceSkill,
} from "../../src/skills/source.js";
import {
  claudeLinkOf,
  skillFolderOf,
  type SkillsSync,
  type SkillSyncResult,
} from "../../src/skills/status.js";
import { syncSkills, type SkillsProject, type SyncDeps } from "../../src/skills/sync.js";

/**
 * Most skills tests are about one skill, `agboss` (the only one the repository ships today): these
 * helpers read a sync's result as that skill's, so a test says what happened to it. The tests of the
 * whole bundle (#999) use `syncSkills` and `result.skills` directly.
 */

export const SKILLS_FOLDER = skillFolderOf("agboss");
export const CLAUDE_SKILLS_LINK = claudeLinkOf("agboss");

/** The CLI's own `agboss` skill. */
export const agbossSkill = (): SourceSkill => {
  const found = cliSkillsSource()?.skills.find((skill) => skill.name === "agboss");
  if (found === undefined) throw new Error("the CLI's agboss ships no agboss skill");
  return found;
};

/** The files of the CLI's own `agboss` skill. */
export const agbossFiles = (): readonly SkillFile[] => skillFilesOf(agbossSkill());

/** What happened to the `agboss` skill; for a sync that did not run (off, failed) the sync's own status. */
export function agbossResultOf(sync: SkillsSync): SkillSyncResult {
  return (
    sync.result.skills.find((skill) => skill.name === "agboss") ?? {
      name: "agboss",
      status: sync.result.status,
      folder: SKILLS_FOLDER,
      written: [],
      removed: [],
    }
  );
}

/** A sync whose `result` is the `agboss` skill's (and still carries every skill as `skills`). */
export function syncAgboss(
  project: SkillsProject,
  command: string,
  deps?: SyncDeps,
): SkillsSync & { readonly result: SkillSyncResult & SkillsSync["result"] } {
  const done = syncSkills(project, command, deps);
  return { ...done, result: { ...agbossResultOf(done), skills: done.result.skills } as never };
}
