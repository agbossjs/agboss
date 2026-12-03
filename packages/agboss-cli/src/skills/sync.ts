import { join } from "node:path";
import { LinkedPathError, linkedWarning, outsideProject, outsideWarning } from "./containment.js";
import { syncCopy, type SkillCopy } from "./copy.js";
import { linkClaudeSkills, REAL_LINK_OPS, type LinkOps } from "./link.js";
import { skillsLines, skillsWarningText } from "./lines.js";
import { removeLeftovers, restoreLeftover, type BundleSkill } from "./leftovers.js";
import { DEFAULT_LOCK, LOCK_NAME, withSyncLock, type LockOptions } from "./lock.js";
import { readManifest } from "./manifest.js";
import { planSync } from "./plan.js";
import { REAL_REPLACE_OPS, type ReplaceOps } from "./replace.js";
import { shadowWarning } from "./shadow.js";
import {
  claudeLinkOf,
  skillFolderOf,
  SKILLS_ROOT,
  SkillsSyncStatus,
  SkillsWarningCode,
  type SkillsSync,
  type SkillsWarning,
  type SkillSyncResult,
} from "./status.js";
import { skillFilesOf, skillsSourceOf, type SkillsSource } from "./source.js";

export { skillsLines, skillsWarningText };

/**
 * The sync of a project's skills (#305, #983, #999): `.agents/skills/<name>/` for every skill the
 * `agboss` the project resolves ships (`agboss`, `agboss-pipeline`, `agboss-evolve`) — the one
 * committed copy every coding agent reads — made equal to that bundle, by `agboss check --sync-only`
 * (so `npm install`'s postinstall), `agboss skills sync` and `agboss create`. A 0.1.x
 * `.claude/skills/agboss/` folder is moved there; `.claude/skills/<name>` becomes a local link to
 * each, checked on every run. A version change replaces a folder, a missing or edited file at the
 * same version is repaired, a newer compatible revision on disk is kept, files of the project's
 * own and folders of other skills are never touched. Never an error: every problem is a warning and
 * the command goes on.
 */

/** The project the sync works on: its root and whether `"agboss": { "skills": false }` turned it off. */
export interface SkillsProject {
  readonly root: string;
  readonly isEnabled: boolean;
}

/** What a test may swap: the link's and the replace's file-system calls, the home folder. */
export interface SyncDeps {
  readonly link?: LinkOps;
  readonly replace?: ReplaceOps;
  readonly home?: () => string | undefined;
  readonly lock?: LockOptions;
}

/** What the command says when the folder cannot be written: `the check went on`. */
const goneOn = (command: string): string =>
  command === "check" ? "the check went on" : `agboss ${command} went on`;

const failed = (
  code: SkillsWarningCode,
  message: string,
  more: readonly SkillsWarning[] = [],
): SkillsSync => ({
  result: { status: SkillsSyncStatus.Failed, folder: SKILLS_ROOT, skills: [] },
  warnings: [{ code, message }, ...more],
});

/** The source's absence as a warning: no `agboss` at all, or one older than the skills. */
const noFramework = (source: SkillsSource | undefined): SkillsSync =>
  failed(
    SkillsWarningCode.NoFramework,
    source === undefined
      ? "agboss is not installed in node_modules — skills not synced (npm install)"
      : `agboss ${source.version} ships no skills — skills not synced (upgrade agboss)`,
  );

/** Every skill of the source with its files, as one sync works on them. */
const copiesOf = (source: SkillsSource): readonly SkillCopy[] =>
  source.skills.map((skill) => ({
    name: skill.name,
    files: skillFilesOf(skill),
    source: { version: source.version, revision: source.revision },
  }));

/** What the sync does to one skill: its copy, then its link. */
function writeSkill(
  root: string,
  copy: SkillCopy,
  ops: { readonly link: LinkOps; readonly replace: ReplaceOps },
): { readonly result: SkillSyncResult; readonly warnings: readonly SkillsWarning[] } {
  const done = syncCopy(root, copy, ops);
  const link = done.isMoveOpen ? undefined : linkClaudeSkills(root, copy.name, ops.link);
  const result =
    link === undefined
      ? done.result
      : { ...done.result, link: { path: claudeLinkOf(copy.name), status: link.status } };
  return { result, warnings: [...done.warnings, ...(link?.warnings ?? [])] };
}

/** The copies and their links, written while the project's sync lock is held. */
function writeProject(
  root: string,
  copies: readonly SkillCopy[],
  ops: { readonly link: LinkOps; readonly replace: ReplaceOps },
  renew: () => void,
): SkillsSync {
  const names = copies.map((copy) => copy.name);
  for (const name of names) restoreLeftover(root, name, names, ops.replace);
  renew();
  const bundle: BundleSkill[] = copies.map(({ name, files }) => ({ name, files }));
  const warnings: SkillsWarning[] = [...removeLeftovers(root, bundle, ops.replace)];
  renew();
  const skills: SkillSyncResult[] = [];
  for (const copy of copies) {
    const done = writeSkill(root, copy, ops);
    renew();
    skills.push(done.result);
    warnings.push(...done.warnings);
  }
  return {
    result: { status: SkillsSyncStatus.Synced, folder: SKILLS_ROOT, skills },
    warnings,
  };
}

/**
 * The sync that could not take the lock: another sync was writing for the whole wait. What it left
 * is read, not written: current (or a newer revision kept) says nothing, anything else is said once.
 */
function skippedProject(root: string, copies: readonly SkillCopy[]): SkillsSync {
  const plans = copies.map((copy) => {
    const target = join(root, skillFolderOf(copy.name));
    return { copy, plan: planSync(target, readManifest(target), copy.files, copy.source) };
  });
  const isQuiet = plans.every(
    ({ plan }) =>
      plan.status === SkillsSyncStatus.Current || plan.status === SkillsSyncStatus.Preserved,
  );
  if (!isQuiet)
    return failed(
      SkillsWarningCode.SyncFailed,
      `${SKILLS_ROOT} not written: another agboss sync holds ${join(".agents", LOCK_NAME)} — run npx agboss skills sync again`,
    );
  return {
    result: {
      status: SkillsSyncStatus.Synced,
      folder: SKILLS_ROOT,
      skills: plans.map(({ copy, plan }) => ({
        name: copy.name,
        status: plan.status,
        version: copy.source.version,
        revision: copy.source.revision,
        folder: skillFolderOf(copy.name),
        written: [],
        removed: [],
      })),
    },
    warnings: [],
  };
}

/** The copies, their links and the shadow check of a project whose source is known. */
function syncProject(
  root: string,
  source: SkillsSource,
  ops: { readonly link: LinkOps; readonly replace: ReplaceOps; readonly lock: LockOptions },
  shadowed: readonly SkillsWarning[],
): SkillsSync {
  const copies = copiesOf(source);
  const outside = outsideProject(
    root,
    ops.link,
    copies.map((copy) => copy.name),
  );
  if (outside !== undefined)
    return failed(SkillsWarningCode.OutsideProject, outsideWarning(outside).message, shadowed);
  const held = withSyncLock(root, (renew) => writeProject(root, copies, ops, renew), ops.lock);
  const done = held?.value ?? skippedProject(root, copies);
  return { result: done.result, warnings: [...done.warnings, ...shadowed] };
}

/** What a sync that threw says: a refused link is `outside-project`, anything else `sync-failed`. */
function failureOf(
  error: unknown,
  command: string,
  shadowed: readonly SkillsWarning[],
): SkillsSync {
  if (error instanceof LinkedPathError)
    return failed(
      SkillsWarningCode.OutsideProject,
      linkedWarning(error.relative).message,
      shadowed,
    );
  const reason = error instanceof Error ? error.message : String(error);
  return failed(
    SkillsWarningCode.SyncFailed,
    `${SKILLS_ROOT} not written: ${reason} — ${goneOn(command)}`,
    shadowed,
  );
}

/** The personal-skill warnings of every skill of the bundle. */
function shadowsOf(source: SkillsSource, home: SyncDeps["home"]): readonly SkillsWarning[] {
  return source.skills.flatMap((skill) => {
    const found = shadowWarning(skill.name, source.version, home);
    return found === undefined ? [] : [found];
  });
}

/** Syncs the project's skills; `command` names who asked, for the warnings. */
export function syncSkills(
  project: SkillsProject,
  command: string,
  deps: SyncDeps = {},
): SkillsSync {
  if (!project.isEnabled)
    return {
      result: { status: SkillsSyncStatus.Off, folder: SKILLS_ROOT, skills: [] },
      warnings: [],
    };
  const source = skillsSourceOf(project.root);
  if (source?.hasSkills !== true) return noFramework(source);
  const ops = {
    link: deps.link ?? REAL_LINK_OPS,
    replace: deps.replace ?? REAL_REPLACE_OPS,
    lock: deps.lock ?? DEFAULT_LOCK,
  };
  const shadowed = shadowsOf(source, deps.home);
  try {
    return syncProject(project.root, source, ops, shadowed);
  } catch (error) {
    return failureOf(error, command, shadowed);
  }
}
