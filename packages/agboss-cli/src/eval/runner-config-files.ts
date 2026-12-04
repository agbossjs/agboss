import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** The files a runner config's closure is made of, and how a reference finds one (see `runner-config-closure`). */

/** Every config file of the test runner and the bundler: vitest, vite and a vitest workspace, any extension. */
export const RUNNER_CONFIG =
  /^(vitest\.config|vite\.config|vitest\.workspace)\.(ts|mts|cts|js|mjs|cjs|json)$/;

export const CODE = [".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".json"];
/** The file a relative reference names: itself, with an extension, or a directory's index; none when nothing is there. */
export function fileOf(root: string, from: string, reference: string): string | undefined {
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
export function insideRoot(root: string, file: string): boolean {
  const inside = relative(realpathSync(root), realpathSync(file));
  return !inside.startsWith("..") && !isAbsolute(inside);
}

/** A file the closure reads: as config (the allowlist) when it is a runner config by name, else as code. */
export interface Reached {
  readonly file: string;
  readonly config: boolean;
  /** An installed package's entry: digested under this name (not its place), and not followed. */
  readonly label?: string;
  /** The text to digest when it is not a file's (a package's whole folder). */
  readonly text?: string;
}

/** What the whole closure learns, checked once it is complete: every config's aliases, and every package named. */
export interface Sink {
  readonly aliases: string[];
  readonly packages: { readonly file: string; readonly specifier: string }[];
}

export const asReached = (file: string): Reached => ({
  file,
  config: RUNNER_CONFIG.test(basename(file)),
});

/** The runner configs directly in a folder. */
export const configsIn = (dir: string): Reached[] =>
  readdirSync(dir)
    .filter((name) => RUNNER_CONFIG.test(name))
    .map((name) => ({ file: join(dir, name), config: true }));
