import { lstatSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, type Stats } from "node:fs";
import { dirname, join, relative } from "node:path";
import { outsideProject, outsideWarning } from "./containment.js";
import { readManifest } from "./manifest.js";
import {
  claudeLinkOf,
  LinkStatus,
  skillFolderOf,
  SkillsWarningCode,
  type SkillsWarning,
} from "./status.js";

/**
 * The link `.claude/skills/<name>` → `.agents/skills/<name>` (#983, one per skill, #999): Claude Code and Cline read
 * only `.claude/skills/`, every other agent reads the committed folder. A POSIX relative symlink,
 * on Windows a junction (the one link type that needs no rights). Never a second copy: a link that
 * cannot be made is a warning with the command to run. Checked on every sync, the copy current or
 * not. The file-system calls are a parameter so the Windows paths run on any platform in tests.
 */

/** The file-system calls the link needs. */
export interface LinkOps {
  readonly platform: NodeJS.Platform;
  /** The entry itself (a link is not followed); undefined when there is none. */
  readonly lstat: (path: string) => Pick<Stats, "isSymbolicLink" | "isDirectory"> | undefined;
  /** Where a path resolves to; undefined when it does not (a dangling link). */
  readonly realpath: (path: string) => string | undefined;
  readonly symlink: (target: string, path: string, type: "dir" | "junction") => void;
  readonly unlink: (path: string) => void;
  readonly mkdir: (path: string) => void;
}

/** What the link step did, and the warnings it gives. */
export interface LinkOutcome {
  readonly status: LinkStatus;
  readonly warnings: readonly SkillsWarning[];
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

const isExists = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "EEXIST";

/** The real file system. */
export const REAL_LINK_OPS: LinkOps = {
  platform: process.platform,
  lstat: (path) => {
    try {
      return lstatSync(path);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  },
  realpath: (path) => {
    try {
      return realpathSync(path);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  },
  symlink: (target, path, type) => {
    symlinkSync(target, path, type);
  },
  unlink: (path) => {
    unlinkSync(path);
  },
  mkdir: (path) => {
    mkdirSync(path, { recursive: true });
  },
};

/** A path as it is compared: no `\\?\` prefix, and on Windows no case or separator differences. */
function comparable(path: string, platform: NodeJS.Platform): string {
  const bare = path.startsWith("\\\\?\\") ? path.slice(4) : path;
  return platform === "win32" ? bare.replaceAll("/", "\\").toLowerCase() : bare;
}

const warning = (code: SkillsWarningCode, message: string): SkillsWarning => ({ code, message });

/** The command that makes the link by hand. */
const manualCommand = (platform: NodeJS.Platform, name: string): string =>
  platform === "win32"
    ? `mklink /J ${claudeLinkOf(name).replaceAll("/", "\\")} ${skillFolderOf(name).replaceAll("/", "\\")}`
    : `mkdir -p .claude/skills && ln -s ../../${skillFolderOf(name)} ${claudeLinkOf(name)}`;

const blocked = (reason: string, name: string): LinkOutcome => ({
  status: LinkStatus.Blocked,
  warnings: [
    warning(
      SkillsWarningCode.LinkBlocked,
      `${reason} — Claude Code and Cline will not see the ${name} skill; move your files out and run npx agboss skills sync`,
    ),
  ],
});

/**
 * The symlink's text: relative, so it survives moving the project — from the real place of its
 * folder, since a relative target is read from there (`.claude/skills` may itself be a link).
 */
const relativeTarget = (path: string, copy: string, ops: LinkOps): string =>
  relative(ops.realpath(dirname(path)) ?? dirname(path), ops.realpath(copy) ?? copy);

/** True when `path` is a link that resolves to `copy`. */
function isLinkedTo(path: string, copy: string, ops: LinkOps): boolean {
  const resolved = ops.realpath(path);
  const wanted = ops.realpath(copy);
  return (
    resolved !== undefined &&
    wanted !== undefined &&
    comparable(resolved, ops.platform) === comparable(wanted, ops.platform)
  );
}

/** Makes the link at `path` to `copy`; a failure is a warning with the manual command. */
function create(path: string, copy: string, name: string, ops: LinkOps): LinkOutcome {
  try {
    ops.mkdir(dirname(path));
    if (ops.platform === "win32") ops.symlink(copy, path, "junction");
    else ops.symlink(relativeTarget(path, copy, ops), path, "dir");
    return { status: LinkStatus.Linked, warnings: [] };
  } catch (error) {
    // another run made the link between our lstat and symlink: if it is the right one, all is well
    if (isExists(error) && isLinkedTo(path, copy, ops))
      return { status: LinkStatus.Current, warnings: [] };
    const reason = error instanceof Error ? error.message : String(error);
    return {
      status: LinkStatus.Failed,
      warnings: [
        warning(
          SkillsWarningCode.LinkFailed,
          `${claudeLinkOf(name)} not linked: ${reason} — Claude Code and Cline will not see the ${name} skill until you run: ${manualCommand(ops.platform, name)}`,
        ),
      ],
    };
  }
}

/** The existing link at `path`: kept when it is right, replaced when it is agboss's or dangling. */
function checkLink(path: string, copy: string, name: string, ops: LinkOps): LinkOutcome {
  const resolved = ops.realpath(path);
  const wanted = ops.realpath(copy);
  if (resolved === undefined) return replaced(path, copy, name, ops);
  if (
    wanted !== undefined &&
    comparable(resolved, ops.platform) === comparable(wanted, ops.platform)
  )
    return { status: LinkStatus.Current, warnings: [] };
  if (readManifest(resolved) !== undefined) return replaced(path, copy, name, ops);
  return blocked(
    `${claudeLinkOf(name)} is a link to ${resolved}, not to ${skillFolderOf(name)} — kept`,
    name,
  );
}

function replaced(path: string, copy: string, name: string, ops: LinkOps): LinkOutcome {
  try {
    ops.unlink(path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      status: LinkStatus.Failed,
      warnings: [
        warning(
          SkillsWarningCode.LinkFailed,
          `${claudeLinkOf(name)} not relinked: ${reason} — remove it and run: ${manualCommand(ops.platform, name)}`,
        ),
      ],
    };
  }
  return create(path, copy, name, ops);
}

/** Links `.claude/skills/<name>` to the project's folder of that skill; never throws. */
export function linkClaudeSkills(
  root: string,
  name: string,
  ops: LinkOps = REAL_LINK_OPS,
): LinkOutcome {
  const path = join(root, claudeLinkOf(name));
  const copy = join(root, skillFolderOf(name));
  try {
    const outside = outsideProject(root, ops, [name]);
    if (outside !== undefined)
      return { status: LinkStatus.Blocked, warnings: [outsideWarning(outside)] };
    const found = ops.lstat(path);
    if (found === undefined) return create(path, copy, name, ops);
    if (!found.isSymbolicLink())
      return blocked(`${claudeLinkOf(name)}/ is not managed by agboss`, name);
    return checkLink(path, copy, name, ops);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      status: LinkStatus.Failed,
      warnings: [
        warning(
          SkillsWarningCode.LinkFailed,
          `${claudeLinkOf(name)} not linked: ${reason} — run: ${manualCommand(ops.platform, name)}`,
        ),
      ],
    };
  }
}
