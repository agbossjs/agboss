import { skillsProjectOf } from "./application-path.js";
import type { CliIo } from "./context.js";
import { envelopeOf, envelopeText } from "./envelope.js";
import { versionLines, versionSkew, versionsOf, type SkillsVersions } from "../skills/report.js";
import { skillsWarningText } from "../skills/lines.js";

/**
 * `agboss --version` (`-v`, `--json`) and the `versions` the machine-readable outputs carry (#999):
 * `{ cliVersion, coreVersion, skills }` — the CLI, the `@agboss/core` the project resolves and each
 * skill folder on disk with its revision; `[skills.cli-version-mismatch]` when the first two differ.
 * Read-only and offline.
 */

/** The versions of the project `cwd` is in (none of its skills outside one). */
export function versionsAt(cwd: string): SkillsVersions {
  let root: string | undefined;
  try {
    root = skillsProjectOf(cwd)?.root;
  } catch {
    root = undefined;
  }
  return versionsOf(cwd, root);
}

/** `agboss --version`: prints the versions (one envelope under `--json`) and returns the exit code. */
export function printVersion(io: CliIo, isJson: boolean): number {
  const versions = versionsAt(io.cwd);
  const skew = versionSkew(versions);
  const warnings = skew === undefined ? [] : [skillsWarningText(skew)];
  if (isJson) io.stdout.write(envelopeText(envelopeOf("version", { result: versions, warnings })));
  else {
    io.stdout.write(`${versionLines(versions).join("\n")}\n`);
    warnings.forEach((warning) => io.stderr.write(`warning: ${warning}\n`));
  }
  return 0;
}
