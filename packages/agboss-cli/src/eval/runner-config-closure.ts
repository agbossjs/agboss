import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { canonicalDigest, SurfaceError } from "@agboss/core/internal";
import { refuseUnallowed } from "./runner-config-allow.js";
import {
  CODE,
  RUNNER_CONFIG,
  asReached,
  fileOf,
  insideRoot,
  type Reached,
  type Sink,
} from "./runner-config-files.js";
import { refuseUnfollowable } from "./runner-config-loads.js";
import { namedFile } from "./runner-config-named.js";
import { bareOk } from "./runner-config-packages.js";

const MAX_REACHED = 5000;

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

/** Every string of a JSON value. */
const stringsOfJson = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(stringsOfJson)
      : [];

/** What a config file reaches: the modules it imports (read as config too) and the files its strings name. */
function reachedByConfig(root: string, file: string, text: string, sink: Sink): Reached[] {
  if (file.endsWith(".json"))
    return stringsOfJson(JSON.parse(text)).flatMap((one) =>
      namedFile(root, file, "workspace", one, sink),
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
  sink.aliases.push(...reads.aliases);
  for (const one of reads.bare) sink.packages.push({ file, specifier: one });
  const named = reads.named.flatMap((one) => namedFile(root, file, one.key, one.text, sink));
  const others = reads.strings.flatMap((one) => fileNamedBy(root, file, one) ?? []).map(asReached);
  return [
    ...reads.imports.map(resolves),
    ...named,
    ...others.map((one) => ({ ...one, config: false })),
  ];
}

/** A file read already, and as config when it is to be read as config. */
const skipped = (
  reached: ReadonlyMap<string, string>,
  asConfig: ReadonlySet<string>,
  file: string,
  config: boolean,
): boolean => reached.has(file) && (!config || asConfig.has(file));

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
  const sink: Sink = { aliases: [], packages: [] };
  let queue: Reached[] = [...new Set(start)].map((file) => ({ file, config: true }));
  while (queue.length > 0) {
    const next: Reached[] = [];
    for (const { file, config, label, text: given } of queue) {
      if (skipped(reached, asConfig, file, config)) continue;
      capOk(reached.size);
      const text = given ?? readFileSync(file, "utf8");
      reached.set(file, text);
      if (config) asConfig.add(file);
      if (label !== undefined) {
        labels.set(file, label);
        continue;
      }
      next.push(
        ...(config
          ? reachedByConfig(root, file, text, sink)
          : referencedBy(root, file, text).map((one) => ({ file: one, config: false }))),
      );
    }
    queue = next;
  }
  for (const { file, specifier } of sink.packages) bareOk(root, file, specifier, sink.aliases);
  return canonicalDigest(
    [...reached].map(([file, text]) => [labels.get(file) ?? relative(root, file), text]).sort(),
  );
}
