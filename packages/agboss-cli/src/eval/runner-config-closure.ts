import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalDigest, SurfaceError } from "@agboss/core/internal";
import { refuseUnallowed } from "./runner-config-allow.js";
import { bareOk, packageEntryOf } from "./runner-config-packages.js";
import { refuseUnfollowable } from "./runner-config-loads.js";

/** Every config file of the test runner and the bundler: vitest, vite and a vitest workspace, any extension. */
const RUNNER_CONFIG =
  /^(vitest\.config|vite\.config|vitest\.workspace)\.(ts|mts|cts|js|mjs|cjs|json)$/;

const CODE = [".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".json"];
const MAX_REACHED = 5000;

/** The file a relative reference names: itself, with an extension, or a directory's index; none when nothing is there. */
function fileOf(root: string, from: string, reference: string): string | undefined {
  const base = resolve(dirname(from), reference);
  const stem = base.replace(/\.(c|m)?js$/, "");
  const tries = [
    base,
    ...CODE.map((ext) => base + ext),
    ...CODE.map((ext) => stem + ext),
    ...CODE.map((ext) => join(base, `index${ext}`)),
  ];
  const found = tries.find((one) => existsSync(one) && statSync(one).isFile());
  return found !== undefined && insideRoot(root, found) ? found : undefined;
}

/** Whether a file is in the project: a link is followed to what it points at, so a link out of the project is outside. */
function insideRoot(root: string, file: string): boolean {
  const inside = relative(realpathSync(root), realpathSync(file));
  return !inside.startsWith("..") && !isAbsolute(inside);
}

/** The files named by `--config <file>`, `--config=<file>` and `-c <file>` in the scripts' bodies. */
function configsNamedBy(
  scripts: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
): string[] {
  return Object.values(scripts ?? {}).flatMap((one) =>
    Object.values(one).flatMap((body) =>
      [...body.matchAll(/(?:--config[=\s]|\s-c\s)\s*["']?([^\s"'&|;]+)/g)].flatMap(
        (m) => m[1] ?? [],
      ),
    ),
  );
}

/** The files one non-config file (a setup file, a global setup) refers to by a relative path. */
function referencedBy(root: string, file: string, text: string): string[] {
  if (!CODE.some((ext) => file.endsWith(ext))) return [];
  const loaded = file.endsWith(".json")
    ? []
    : refuseUnfollowable(file, text, (reference) => fileOf(root, file, reference) !== undefined);
  const named = [...text.matchAll(/["'`](\.{1,2}\/[^"'`\s]*)["'`]/g)].map(
    (match) => match[1] ?? "",
  );
  return [...new Set([...loaded, ...named])].flatMap(
    (reference) => fileOf(root, file, reference) ?? [],
  );
}

/** A string of a config that looks like a path to a file of the project: from the config's folder or from the project root. */
function fileNamedBy(root: string, config: string, text: string): string | undefined {
  if (!/^[\w@./-]+$/.test(text) || !/[./]/.test(text) || text.startsWith("node:")) return undefined;
  return [resolve(dirname(config), text), resolve(root, text)]
    .flatMap((base) => [base, ...CODE.map((ext) => base + ext)])
    .find((one) => existsSync(one) && statSync(one).isFile() && insideRoot(root, one));
}

/** A file the closure reads: as config (the allowlist) when it is a runner config by name, else as code. */
interface Reached {
  readonly file: string;
  readonly config: boolean;
  /** An installed package's entry: digested under this name (not its place), and not followed. */
  readonly label?: string;
}

const asReached = (file: string): Reached => ({ file, config: RUNNER_CONFIG.test(basename(file)) });

/** The runner configs directly in a folder. */
const configsIn = (dir: string): Reached[] =>
  readdirSync(dir)
    .filter((name) => RUNNER_CONFIG.test(name))
    .map((name) => ({ file: join(dir, name), config: true }));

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
function namedFile(root: string, config: string, key: string, text: string): Reached[] {
  const grouped = key === "workspace" || key === "projects";
  const projects = grouped && text.includes("*") ? projectsOf(root, config, text) : undefined;
  const file = fileOf(root, config, text) ?? fileOf(root, join(root, "x"), text);
  const dir = grouped ? dirNamed(root, config, text) : undefined;
  if (projects !== undefined) return projects;
  if (file !== undefined) return [asReached(file)];
  if (dir !== undefined) return configsIn(dir);
  if (mayBePackage(root, text)) {
    bareOk(root, config, text, []);
    return [{ file: packageEntryOf(config, text), config: false, label: `package:${text}` }];
  }
  throw new SurfaceError({
    path: "runner-config",
    reason: `${relative(dirname(config), config)}: \`${key}\` names "${text}", which is no file of the project, no folder of projects and no installed package: the policy surface cannot follow it`,
  });
}

/** Every string of a JSON value. */
const stringsOfJson = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(stringsOfJson)
      : [];

/** What a config file reaches: the modules it imports (read as config too) and the files its strings name. */
function reachedByConfig(root: string, file: string, text: string): Reached[] {
  if (file.endsWith(".json"))
    return stringsOfJson(JSON.parse(text)).flatMap((one) =>
      namedFile(root, file, "workspace", one),
    );
  const reads = refuseUnallowed(file, text);
  const resolves = (reference: string): Reached => {
    const found = fileOf(root, file, reference);
    if (found === undefined)
      throw new SurfaceError({
        path: "runner-config",
        reason: `${relative(dirname(file), file)}: the module "${reference}" it loads is not a file of the project: the policy surface cannot follow it`,
      });
    return { file: found, config: true };
  };
  for (const one of reads.bare) bareOk(root, file, one, reads.aliases);
  const named = reads.named.flatMap((one) => namedFile(root, file, one.key, one.text));
  const others = reads.strings.flatMap((one) => fileNamedBy(root, file, one) ?? []).map(asReached);
  return [
    ...reads.imports.map(resolves),
    ...named,
    ...others.map((one) => ({ ...one, config: false })),
  ];
}

/** The closure is followed to its end; a project that reaches more files than the cap is refused, never cut short. */
function capOk(size: number): void {
  if (size >= MAX_REACHED)
    throw new SurfaceError({
      path: "runner-config",
      reason: "reaches more files than the policy surface follows",
    });
}

/**
 * The test runner's and the bundler's configuration, with every file it reaches — an imported module, and every
 * file a string of it names (`setupFiles: ["setup.ts"]`, with or without `./`, from the config's folder or the
 * project root) — and every config a script names with `--config`: a setup file that neuters `expect` is the policy,
 * as the config is. By content, by path. The config and the modules it imports hold only what the allowlist of
 * `runner-config-allow` admits; the setup code they name is followed through its imports. The framework's own sources
 * an alias points at are beyond that, which is the project's code, not its runner's policy.
 */
export function runnerDigestsOf(
  root: string,
  scripts: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
): string | undefined {
  const start = [
    ...readdirSync(root)
      .filter((name) => RUNNER_CONFIG.test(name))
      .map((name) => join(root, name)),
    ...configsNamedBy(scripts).flatMap((name) => fileOf(root, join(root, "x"), name) ?? []),
  ];
  if (start.length === 0) return undefined;
  const reached = new Map<string, string>();
  // a file is read as config (the allowlist) or as code (its imports followed); the stricter reading wins
  const asConfig = new Set<string>();
  const labels = new Map<string, string>();
  let queue: Reached[] = [...new Set(start)].map((file) => ({ file, config: true }));
  while (queue.length > 0) {
    const next: Reached[] = [];
    for (const { file, config, label } of queue) {
      if (reached.has(file) && (!config || asConfig.has(file))) continue;
      capOk(reached.size);
      const text = readFileSync(file, "utf8");
      reached.set(file, text);
      if (config) asConfig.add(file);
      if (label !== undefined) {
        labels.set(file, label);
        continue;
      }
      next.push(
        ...(config
          ? reachedByConfig(root, file, text)
          : referencedBy(root, file, text).map((one) => ({ file: one, config: false }))),
      );
    }
    queue = next;
  }
  return canonicalDigest(
    [...reached].map(([file, text]) => [labels.get(file) ?? relative(root, file), text]).sort(),
  );
}
