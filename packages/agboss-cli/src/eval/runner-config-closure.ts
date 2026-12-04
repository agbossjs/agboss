import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalDigest, SurfaceError } from "@agboss/core/internal";
import { refuseUnallowed } from "./runner-config-allow.js";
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

/** A string of a config that names a file the way the runner resolves it: from the config's folder or from the project root; a bare word is no path. */
function fileNamedBy(root: string, config: string, text: string): string | undefined {
  if (!/^[\w@./-]+$/.test(text) || !/[./]/.test(text) || text.startsWith("node:")) return undefined;
  return [resolve(dirname(config), text), resolve(root, text)]
    .flatMap((base) => [base, ...CODE.map((ext) => base + ext)])
    .find((one) => existsSync(one) && statSync(one).isFile() && insideRoot(root, one));
}

/** What a config file reaches: the modules it imports (read as config too) and the files its strings name (read as setup code). */
function reachedByConfig(
  root: string,
  file: string,
  text: string,
): { config: string[]; code: string[] } {
  if (file.endsWith(".json")) return { config: [], code: [] };
  const reads = refuseUnallowed(file, text);
  const resolves = (reference: string): string => {
    const found = fileOf(root, file, reference);
    if (found === undefined)
      throw new SurfaceError({
        path: "runner-config",
        reason: `${relative(dirname(file), file)}: the module "${reference}" it loads is not a file of the project: the policy surface cannot follow it`,
      });
    return found;
  };
  return {
    config: reads.imports.map(resolves),
    code: reads.strings.flatMap((one) => fileNamedBy(root, file, one) ?? []),
  };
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
  let queue: { file: string; config: boolean }[] = [...new Set(start)].map((file) => ({
    file,
    config: true,
  }));
  while (queue.length > 0) {
    const next: { file: string; config: boolean }[] = [];
    for (const { file, config } of queue) {
      if (reached.has(file) && (!config || asConfig.has(file))) continue;
      if (reached.size >= MAX_REACHED)
        throw new SurfaceError({
          path: "runner-config",
          reason: "reaches more files than the policy surface follows",
        });
      const text = readFileSync(file, "utf8");
      reached.set(file, text);
      if (config) {
        asConfig.add(file);
        const found = reachedByConfig(root, file, text);
        next.push(
          ...found.config.map((one) => ({ file: one, config: true })),
          ...found.code.map((one) => ({ file: one, config: false })),
        );
      } else
        next.push(...referencedBy(root, file, text).map((one) => ({ file: one, config: false })));
    }
    queue = next;
  }
  return canonicalDigest([...reached].map(([file, text]) => [relative(root, file), text]).sort());
}
