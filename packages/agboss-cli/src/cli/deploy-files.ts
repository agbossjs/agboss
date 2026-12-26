import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { GeneratedFile, ManifestFile } from "@agboss/core/internal";
import { flagOption, textOption, type CommandContext } from "./context.js";
import { CliError, usageError } from "./errors.js";

/** The files of `agboss deploy generate | check` (#1617): the manifests written, never over one that differs, and read. */

function write(context: CommandContext, dir: string, files: readonly GeneratedFile[]): string[] {
  const root = resolve(context.io.cwd, dir);
  const differing = files.filter(
    ({ path, content }) =>
      existsSync(join(root, path)) && readFileSync(join(root, path), "utf8") !== content,
  );
  if (differing.length > 0 && !flagOption(context.values, "force"))
    throw new CliError(
      "conflict",
      "deploy.output-exists",
      `${differing.map(({ path }) => path).join(", ")} exist in ${dir} and differ from what is generated`,
      { hint: "--force overwrites them" },
    );
  mkdirSync(root, { recursive: true });
  const written = files.filter(
    ({ path }) => !existsSync(join(root, path)) || differing.some((one) => one.path === path),
  );
  for (const { path, content } of written) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return written.map(({ path }) => path);
}

/** Writes the files to `--output`, or prints them without it; the paths that were written. */
export function delivered(
  context: CommandContext,
  files: readonly GeneratedFile[],
): readonly string[] {
  const output = textOption(context.values, "output");
  if (output === undefined) {
    // a line per call: `say` shows a line feed inside one as text, so that a stored value fakes no line
    for (const { path, content } of files)
      for (const line of [`# ${path}`, ...content.split("\n")]) context.say(line);
    return [];
  }
  const written = write(context, output, files);
  for (const { path } of files)
    context.say(`${written.includes(path) ? "wrote" : "unchanged"} ${join(output, path)}`);
  return written;
}

const MANIFEST = /\.(ya?ml|json)$/;

/** What `agboss deploy check` is given to read. */
export interface GivenManifests {
  readonly files: readonly ManifestFile[];
  /** The folders in the given one: their manifests are not read, which is said. */
  readonly folders: readonly string[];
}

/** The manifests at `given`: one file, or those of a folder in the order of their names. */
export function manifestsAt(context: CommandContext, given: string): GivenManifests {
  const path = resolve(context.io.cwd, given);
  if (!existsSync(path))
    throw usageError(context.command, "deploy.path-not-found", `${given} does not exist`);
  const isFolder = (name: string): boolean => statSync(join(path, name)).isDirectory();
  if (!isFolder(""))
    return { files: [{ path: given, text: readFileSync(path, "utf8") }], folders: [] };
  const names = readdirSync(path).sort();
  return {
    files: names
      .filter((name) => MANIFEST.test(name) && !isFolder(name))
      .map((name) => ({ path: join(given, name), text: readFileSync(join(path, name), "utf8") })),
    folders: names.filter(isFolder),
  };
}
