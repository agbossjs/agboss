import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where the project skills come from (#305, #999): every skill folder under `skills/` of the
 * `@agboss/core` package the project resolves — the nearest `node_modules/@agboss/core` from the
 * project up (workspaces hoisting, pnpm symlinks) — else of the CLI's own. Skills describe the API
 * the project compiles against, so the project's package wins.
 */

/** The folder of the skills inside the package: one folder per skill, each with a `SKILL.md`. */
const SKILLS_FOLDER = "skills";

/** The skills revision of the bundle the package itself ships; an out-of-band update (#1000) raises it on disk. */
const BUNDLE_REVISION = 0;

/** One skill the package ships. */
export interface SourceSkill {
  /** The folder's name, which is the skill's: `agboss`, `agboss-pipeline`, `agboss-evolve`. */
  readonly name: string;
  /** The absolute path of the skill's folder in the package. */
  readonly folder: string;
}

/** One `@agboss/core` package with the skills it ships. */
export interface SkillsSource {
  /** The package's `version`: the version the skills are written for. */
  readonly version: string;
  /** The skills revision the bundle is at. */
  readonly revision: number;
  /** Every skill the package ships, by name. */
  readonly skills: readonly SourceSkill[];
  /** False when that version ships no skills (an `agboss` older than #305). */
  readonly hasSkills: boolean;
}

/** One file of a skill, by its path inside the skill's folder (`references/02-….md`). */
export interface SkillFile {
  /** Relative, with `/` separators on every platform. */
  readonly path: string;
  readonly content: string;
}

/** The `agboss` package Node resolves from `dir`: the nearest `node_modules/agboss` up. */
function agbossPackageFrom(dir: string): string | undefined {
  for (let at = dir; ; at = dirname(at)) {
    const manifest = join(at, "node_modules", "@agboss", "core", "package.json");
    if (existsSync(manifest)) return realpathSync(dirname(manifest));
    if (dirname(at) === at) return undefined;
  }
}

/** The package's version; a package.json that does not say one is not a source. */
function versionOf(packageFolder: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(packageFolder, "package.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null || !("version" in parsed)) return undefined;
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** The skills of the package in `packageFolder`: every folder of `skills/` that holds a `SKILL.md`. */
function sourceIn(packageFolder: string): SkillsSource | undefined {
  const version = versionOf(packageFolder);
  if (version === undefined) return undefined;
  const root = join(packageFolder, SKILLS_FOLDER);
  const skills = existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "SKILL.md")))
        .map((entry) => ({ name: entry.name, folder: join(root, entry.name) }))
        .sort((a, b) => (a.name < b.name ? -1 : 1))
    : [];
  return { version, revision: BUNDLE_REVISION, skills, hasSkills: skills.length > 0 };
}

/** The `agboss` this CLI is built on (its exact dependency). */
export function cliSkillsSource(): SkillsSource | undefined {
  const found = agbossPackageFrom(dirname(fileURLToPath(import.meta.url)));
  return found === undefined ? undefined : sourceIn(found);
}

/** The skills of the `agboss` the project at `root` resolves, else of the CLI's own. */
export function skillsSourceOf(root: string): SkillsSource | undefined {
  const found = agbossPackageFrom(root);
  return (found === undefined ? undefined : sourceIn(found)) ?? cliSkillsSource();
}

/** Every file of one skill's folder, sorted by path. */
export function skillFilesOf(skill: SourceSkill): readonly SkillFile[] {
  return filesUnder(skill.folder).map((path) => ({
    path,
    content: readFileSync(join(skill.folder, path), "utf8"),
  }));
}

/**
 * The paths of every file under `folder`, relative with `/`, sorted. A link is not a file and a
 * link to a folder is not entered (`readdir`'s own recursion walks through it): what lies behind a
 * link is not the folder's.
 */
export function filesUnder(folder: string): readonly string[] {
  if (!existsSync(folder)) return [];
  const found: string[] = [];
  const walk = (at: string, prefix: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(at, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile()) found.push(`${prefix}${entry.name}`);
    }
  };
  walk(folder, "");
  return found.sort();
}
