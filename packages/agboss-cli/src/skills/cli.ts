import { skillsProjectOf } from "../cli/application-path.js";
import type { CommandHandler } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { statusSkills, versionLines, versionSkew, versionsOf } from "./report.js";
import { SkillsSyncStatus, type SkillSyncResult } from "./status.js";
import { skillsLines, skillsWarningText, syncSkills } from "./sync.js";
import { withRevision } from "./versions.js";

/**
 * `agboss skills sync | status` (#999): `sync` makes `.agents/skills/<name>/` equal to the bundle of
 * the `@agboss/core` the project resolves, as `agboss check --sync-only` does; `status` reads the same
 * and writes nothing. Both carry the versions of the CLI, the core and the skills, and
 * `[skills.cli-version-mismatch]` when the CLI and the core differ.
 */

/** One skill's line of `skills status`: what a sync would do to it. */
function statusLine(skill: SkillSyncResult): string {
  const shown = withRevision(skill.version ?? "?", skill.revision ?? 0);
  switch (skill.status) {
    case SkillsSyncStatus.Current:
      return `${skill.folder}: current (${shown})`;
    case SkillsSyncStatus.Installed:
      return `${skill.folder}: missing — a sync installs ${shown}`;
    case SkillsSyncStatus.Updated:
      return `${skill.folder}: out of date — a sync updates it to ${shown}`;
    case SkillsSyncStatus.Repaired:
      return `${skill.folder}: ${String(skill.written.length + skill.removed.length)} file(s) damaged — a sync repairs them`;
    case SkillsSyncStatus.Preserved:
      return `${skill.folder}: kept at ${shown}`;
    case SkillsSyncStatus.NeedsSync:
      return `${skill.folder}: needs-sync — its manifest is old or unreadable; a sync rewrites it as ${shown}`;
    default:
      return `${skill.folder}: ${skill.status}`;
  }
}

export const handle: CommandHandler = async (context) => {
  const [sub] = context.positionals;
  const project = skillsProjectOf(context.io.cwd);
  if (project === undefined)
    throw new CliError(
      "usage",
      "usage.not-in-project",
      'not an AGBoss project: no package.json with an "agboss" field here or above',
    );
  const skew = versionSkew(versionsOf(context.io.cwd, project.root));
  const skewed = skew === undefined ? [] : [skew];
  if (sub === "sync") {
    const sync = syncSkills(project, context.command);
    skillsLines(sync).forEach(context.say);
    skewed.forEach((warning) => {
      context.say(`warning: ${skillsWarningText(warning)}`);
    });
    return {
      // read after the sync: the folders on disk are what it left
      result: { skills: sync.result, versions: versionsOf(context.io.cwd, project.root) },
      warnings: [...sync.warnings, ...skewed].map(skillsWarningText),
    };
  }
  const versions = versionsOf(context.io.cwd, project.root);
  const status = statusSkills(project);
  versionLines(versions).forEach(context.say);
  status.result.skills.map(statusLine).forEach(context.say);
  [...status.warnings, ...skewed].forEach((warning) => {
    context.say(`warning: ${skillsWarningText(warning)}`);
  });
  return {
    result: { skills: status.result, versions },
    warnings: [...status.warnings, ...skewed].map(skillsWarningText),
  };
};
