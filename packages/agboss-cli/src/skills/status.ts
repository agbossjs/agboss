/** What the sync of a project's skills did (#305), as `--json` carries it in `result.skills`. */

/** The folder every agent scans for skills, relative to the project's root (#983). */
export const SKILLS_ROOT = ".agents/skills";

/** The folder Claude Code and Cline scan: one local link per skill in it. */
export const CLAUDE_SKILLS_ROOT = ".claude/skills";

/** The project's folder of the skill `name`, relative to its root: the one managed copy, committed (#983, #999). */
export const skillFolderOf = (name: string): string => `${SKILLS_ROOT}/${name}`;

/** The local link Claude Code and Cline find the skill `name` through (for `agboss` also the folder 0.1.x wrote). */
export const claudeLinkOf = (name: string): string => `${CLAUDE_SKILLS_ROOT}/${name}`;

/** The prefix of the atomic swap's temporary folders, in `.agents/` (never in a scanned `skills/`). */
export const TEMP_PREFIX = ".agboss-skills-";

/** What a sync found and did. */
export enum SkillsSyncStatus {
  /** The folder matches the installed `agboss`: nothing written. */
  Current = "current",
  /** The folder (or its manifest) was missing: written. */
  Installed = "installed",
  /** Another `agboss` version than the manifest's: the folder replaced. */
  Updated = "updated",
  /** The same version, a file missing or edited by hand: restored. */
  Repaired = "repaired",
  /** A newer compatible revision of the same version, hash-verified (or an unhashed complete install): left as it is (#999). */
  Preserved = "preserved",
  /** `"agboss": { "skills": false }` in package.json: nothing read or written. */
  Off = "off",
  /** The whole sync ran (the result's `skills` say what became of each skill). */
  Synced = "synced",
  /** Not synced: no `agboss` to take the skills from, or the folder could not be written. */
  Failed = "failed",
}

/** The warnings a sync gives; none of them changes the command's exit code. */
export enum SkillsWarningCode {
  LocalEdit = "skills.local-edit",
  UnmanagedFile = "skills.unmanaged-file",
  SyncFailed = "skills.sync-failed",
  NoFramework = "skills.no-framework",
  Moved = "skills.moved",
  LinkBlocked = "skills.link-blocked",
  LinkFailed = "skills.link-failed",
  Shadowed = "skills.shadowed",
  OutsideProject = "skills.outside-project",
  /** A complete install that carries no file hashes: kept, not verified (#999). */
  Unverified = "skills.unverified",
  /** A newer revision whose files no longer match its own hashes: kept, with how to recover (#999). */
  CorruptRevision = "skills.corrupt-revision",
  /** The skills on disk are for a newer `@agboss/core` than the project's: kept (#999). */
  NewerThanCore = "skills.newer-than-core",
  /** `@agboss/cli` and `@agboss/core` are not the same version (#999). */
  CliVersionMismatch = "skills.cli-version-mismatch",
}

/** What the sync found at the Claude link. */
export enum LinkStatus {
  /** Created (or replaced) now. */
  Linked = "linked",
  /** Already resolves to the skills folder. */
  Current = "current",
  /** Something of the project's is in the way: left alone. */
  Blocked = "blocked",
  /** The link could not be made: a warning says what to run. */
  Failed = "failed",
}

/** The link `.claude/skills/agboss` and what happened to it. */
export interface SkillsLink {
  readonly path: string;
  readonly status: LinkStatus;
}

/** One warning of a sync. */
export interface SkillsWarning {
  readonly code: SkillsWarningCode;
  readonly message: string;
}

/** What the sync did to one skill folder of the bundle (#999). */
export interface SkillSyncResult {
  /** The skill's folder name: `agboss`, `agboss-pipeline`, … */
  readonly name: string;
  readonly status: SkillsSyncStatus;
  /** The `agboss` version the folder is now for (unset when not synced). */
  readonly version?: string;
  /** The skills revision of the folder now (`0` for the bundle itself; unset when not synced). */
  readonly revision?: number;
  /** The manifest's version before an update. */
  readonly previous?: string;
  readonly folder: string;
  /** The files written, by their path inside the folder (the manifest not counted). */
  readonly written: readonly string[];
  /** The files of the old manifest the new version does not have. */
  readonly removed: readonly string[];
  /** The Claude link; unset when off, not synced, or the copy was not written. */
  readonly link?: SkillsLink;
  /** Set on the run that moved the 0.1.x folder `.claude/skills/agboss` to `folder`. */
  readonly moved?: { readonly from: string };
}

/** `result.skills` of `agboss check --sync-only --json` / `agboss skills sync --json` / `agboss generate --json`: every skill of the bundle. */
export interface SkillsSyncResult {
  /** `off` / `failed` for the whole sync, else the sync's one status: `synced`. */
  readonly status: SkillsSyncStatus.Off | SkillsSyncStatus.Failed | SkillsSyncStatus.Synced;
  /** The folder of every skill, relative to the project's root. */
  readonly folder: string;
  readonly skills: readonly SkillSyncResult[];
}

/** A sync's result and its warnings. */
export interface SkillsSync {
  readonly result: SkillsSyncResult;
  readonly warnings: readonly SkillsWarning[];
}
