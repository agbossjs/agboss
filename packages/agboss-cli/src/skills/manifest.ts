import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { SkillFile } from "./source.js";
import { apiLineOf } from "./versions.js";

/**
 * The manifest of one skill folder (#305, #999): `.agboss-skills.json` — the `agboss` version the
 * files were written for, its API line (`0.1`), the skills revision (`0` for the bundle itself; an
 * out-of-band update raises it) and the sha256 of each file, so a sync tells an upgrade, a missing
 * file, a hand edit and a newer revision apart without the source at hand. One format only: a
 * manifest without `revision` or `files` (an older or a broken one) is not read — the folder is
 * `needs-sync` and a sync rewrites it (#999, clean slate).
 */

/** The manifest's file name inside the skills folder. */
export const MANIFEST_FILE = ".agboss-skills.json";

/** `sha256-<hex>` of a file, by its path inside the skills folder. */
export type SkillFileHashes = Readonly<Record<string, string>>;

/** What `.agboss-skills.json` holds. */
export interface SkillsManifest {
  readonly version: string;
  /** `major.minor` of `version`. */
  readonly apiLine: string;
  /** The skills revision on top of `version`. */
  readonly revision: number;
  /** The hash of each file. */
  readonly files: SkillFileHashes;
}

const ManifestSchema = z.object({
  version: z.string().min(1),
  apiLine: z.string().min(1),
  revision: z.number().int().nonnegative(),
  files: z.record(z.string(), z.string()),
});

/** `sha256-<hex>` of a text. */
export const hashOf = (content: string): string =>
  `sha256-${createHash("sha256").update(content).digest("hex")}`;

/** The manifest of `files`, written for `version` at skills `revision`. */
export const manifestOf = (
  version: string,
  files: readonly SkillFile[],
  revision = 0,
): SkillsManifest => ({
  version,
  apiLine: apiLineOf(version) ?? version,
  revision,
  files: Object.fromEntries(files.map((file) => [file.path, hashOf(file.content)])),
});

/** The manifest as it is written: JSON, two-space indents, a final newline. */
export const manifestText = (manifest: SkillsManifest): string =>
  `${JSON.stringify(manifest, null, 2)}\n`;

/** Whether the folder has a manifest file, readable or not: one that `readManifest` cannot read is `needs-sync`. */
export const hasManifestFile = (folder: string): boolean => existsSync(join(folder, MANIFEST_FILE));

/** The folder's manifest; undefined when it is missing, old or broken (then nothing is managed). */
export function readManifest(folder: string): SkillsManifest | undefined {
  const file = join(folder, MANIFEST_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = ManifestSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.success) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}
