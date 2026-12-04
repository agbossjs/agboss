import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { keptWarnings, planWarnings } from "./warnings.js";
import { readManifest } from "./manifest.js";
import { planSync } from "./plan.js";
import { shadowWarning } from "./shadow.js";
import { skillFilesOf, skillsSourceOf, type SkillsSource } from "./source.js";
import {
  skillFolderOf,
  SKILLS_ROOT,
  SkillsSyncStatus,
  SkillsWarningCode,
  type SkillsSync,
  type SkillsWarning,
} from "./status.js";
import type { SkillsProject, SyncDeps } from "./sync.js";
import { withRevision } from "./versions.js";

/**
 * What a project's skills are, read and never written (#999): the versions of the CLI, of the
 * `@agboss/core` the project resolves and of each skill folder on disk (`agboss --version`, the
 * `versions` of `agboss skills status --json`), the state of every skill against the bundle
 * (`agboss skills status`), and `[skills.cli-version-mismatch]` for a CLI and a core that are not the
 * same release.
 */

/** One skill folder on disk, by its manifest. */
export interface InstalledSkill {
  readonly name: string;
  readonly version: string;
  readonly revision: number;
}

/** The versions `agboss --version` and `--json` report. */
export interface SkillsVersions {
  /** `@agboss/cli`'s own version. */
  readonly cliVersion: string;
  /** The `@agboss/core` the project resolves (else the CLI's own); undefined when none is installed. */
  readonly coreVersion: string | undefined;
  /** The managed skill folders of the project, by name. */
  readonly skills: readonly InstalledSkill[];
}

/** `@agboss/cli`'s version: the nearest package.json above this file that is its own. */
export function cliVersion(): string {
  for (let at = dirname(fileURLToPath(import.meta.url)); ; at = dirname(at)) {
    const file = join(at, "package.json");
    if (existsSync(file)) {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "name" in parsed &&
        parsed.name === "@agboss/cli" &&
        "version" in parsed &&
        typeof parsed.version === "string"
      )
        return parsed.version;
    }
    if (dirname(at) === at) return "unknown";
  }
}

/** The managed skill folders under `.agents/skills/` of `root`, by their manifests. */
function installedSkillsOf(root: string): readonly InstalledSkill[] {
  const folder = join(root, SKILLS_ROOT);
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const manifest = readManifest(join(folder, entry.name));
      return manifest === undefined
        ? []
        : [{ name: entry.name, version: manifest.version, revision: manifest.revision }];
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The versions of the CLI, the project's core and the skills on disk; `root` undefined outside a project. */
export function versionsOf(cwd: string, root: string | undefined): SkillsVersions {
  return {
    cliVersion: cliVersion(),
    coreVersion: skillsSourceOf(root ?? cwd)?.version,
    skills: root === undefined ? [] : installedSkillsOf(root),
  };
}

/** `[skills.cli-version-mismatch]` when the CLI and the core it works with are not the same version. */
export function versionSkew(versions: SkillsVersions): SkillsWarning | undefined {
  const { cliVersion: cli, coreVersion: core } = versions;
  if (core === undefined || core === cli) return undefined;
  return {
    code: SkillsWarningCode.CliVersionMismatch,
    message: `@agboss/cli ${cli} and @agboss/core ${core} are not the same version — a globally cached agboss lags behind the project; run the project's own: npx agboss, or install @agboss/cli@${core}`,
  };
}

/** `agboss 0.1.2 · @agboss/core 0.1.2 · agboss 0.1.2+r0 · …` as `--version` prints it. */
export function versionLines(versions: SkillsVersions): readonly string[] {
  return [
    `agboss ${versions.cliVersion}`,
    `@agboss/core ${versions.coreVersion ?? "not installed"}`,
    ...versions.skills.map(
      (skill) => `skill ${skill.name} ${withRevision(skill.version, skill.revision)}`,
    ),
  ];
}

/**
 * What a sync would do, read from disk and written nowhere: per skill the status of its plan
 * (`installed` — missing, `needs-sync` — an old or broken manifest, `updated` — another version,
 * `repaired` — a damaged file, `preserved` — a newer revision kept, `current`) and the warnings a sync would give.
 */
export function statusSkills(
  project: SkillsProject,
  source: SkillsSource | undefined = skillsSourceOf(project.root),
  deps: Pick<SyncDeps, "home"> = {},
): SkillsSync {
  if (!project.isEnabled)
    return {
      result: { status: SkillsSyncStatus.Off, folder: SKILLS_ROOT, skills: [] },
      warnings: [],
    };
  if (source?.hasSkills !== true)
    return {
      result: { status: SkillsSyncStatus.Failed, folder: SKILLS_ROOT, skills: [] },
      warnings: [
        {
          code: SkillsWarningCode.NoFramework,
          message:
            source === undefined
              ? "agboss is not installed in node_modules — skills not read (npm install)"
              : `agboss ${source.version} ships no skills — skills not read (upgrade agboss)`,
        },
      ],
    };
  const warnings: SkillsWarning[] = [];
  const skills = source.skills.map((skill) => {
    const target = join(project.root, skillFolderOf(skill.name));
    const manifest = readManifest(target);
    const files = skillFilesOf(skill);
    const plan = planSync(target, manifest, files, source);
    if (manifest !== undefined) warnings.push(...keptWarnings(plan, skill.name, manifest));
    if (plan.status === SkillsSyncStatus.Repaired)
      warnings.push(...planWarnings(plan, skill.name, source.version));
    const shadow = shadowWarning(skill.name, source.version, deps.home);
    if (shadow !== undefined) warnings.push(shadow);
    const isKept = plan.status === SkillsSyncStatus.Preserved && manifest !== undefined;
    return {
      name: skill.name,
      status: plan.status,
      version: isKept ? manifest.version : source.version,
      revision: isKept ? manifest.revision : source.revision,
      folder: skillFolderOf(skill.name),
      written: plan.written,
      removed: plan.removed,
    };
  });
  return {
    result: { status: SkillsSyncStatus.Synced, folder: SKILLS_ROOT, skills },
    warnings,
  };
}
