import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { SurfaceError } from "@agboss/core/internal";
import {
  asReached,
  configsIn,
  fileOf,
  insideRoot,
  type Reached,
  type Sink,
} from "./runner-config-files.js";
import { packageDigestOf } from "./runner-config-packages.js";

/** What a string under a key that names files resolves to (see `runner-config-closure`). */

/** Whether a package of that name is installed at the project or above it: a setup file may be one. */
function installed(root: string, text: string): boolean {
  const name = text.startsWith("@")
    ? text.split("/").slice(0, 2).join("/")
    : (text.split("/")[0] ?? "");
  for (let dir = realpathSync(root); ; dir = dirname(dir)) {
    if (name !== "" && existsSync(join(dir, "node_modules", name))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** `dir/*`: every folder of `dir`, and the runner configs in each. */
function projectsOf(root: string, config: string, pattern: string): Reached[] | undefined {
  const parent = /^(.*)\/\*\/?$/.exec(pattern)?.[1];
  if (parent === undefined || /[*?{}[\]!()]/.test(parent)) return undefined;
  const base = [resolve(dirname(config), parent), resolve(root, parent)].find(
    (one) => existsSync(one) && statSync(one).isDirectory() && insideRoot(root, one),
  );
  if (base === undefined) return [];
  return readdirSync(base, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? configsIn(join(base, entry.name)) : [],
  );
}

/** A folder of the project: from the config's folder or from the root. */
const dirNamed = (root: string, config: string, text: string): string | undefined =>
  [resolve(dirname(config), text), resolve(root, text)].find(
    (one) => existsSync(one) && statSync(one).isDirectory() && insideRoot(root, one),
  );

/** Whether a string may be the name of an installed package: no path, no glob, no drive. */
const mayBePackage = (root: string, text: string): boolean =>
  !/[*?{}[\]!()\\:]/.test(text) &&
  !isAbsolute(text) &&
  !text.startsWith(".") &&
  installed(root, text);

/**
 * What a string under a key that names files (`setupFiles`, `globalSetup`, `workspace`) is, resolved the way the
 * runner does: from the project root or the config's folder, with extensions, a folder's index, a folder of
 * projects (`packages/*`). Nothing that resolves, and no package installed under that name, is refused.
 */
export function namedFile(
  root: string,
  config: string,
  key: string,
  text: string,
  sink: Sink,
): Reached[] {
  const grouped = key === "workspace" || key === "projects";
  const projects = grouped && text.includes("*") ? projectsOf(root, config, text) : undefined;
  const file = fileOf(root, config, text) ?? fileOf(root, join(root, "x"), text);
  const dir = grouped ? dirNamed(root, config, text) : undefined;
  if (projects !== undefined) return projects;
  if (file !== undefined) return [asReached(file)];
  if (dir !== undefined) return configsIn(dir);
  if (mayBePackage(root, text)) {
    sink.packages.push({ file: config, specifier: text });
    return [
      {
        file: `package:${text}`,
        config: false,
        label: `package:${text}`,
        text: packageDigestOf(config, text),
      },
    ];
  }
  throw new SurfaceError({
    path: "runner-config",
    reason: `${relative(dirname(config), config)}: \`${key}\` names "${text}", which is no file of the project, no folder of projects and no installed package: the policy surface cannot follow it`,
  });
}
