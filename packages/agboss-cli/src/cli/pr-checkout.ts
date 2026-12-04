import { realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { textOption, type CommandContext } from "./context.js";
import { CliError } from "./errors.js";
import { refuseCodeFrom } from "../eval/policy-git.js";

/**
 * `gate check|run --pr <dir>` (#1467, ADR-0038 "The gate runs from a trusted checkout"): the pull request's
 * tree is data. The CLI and its `node_modules` are the trusted checkout's (the process that is running), the
 * PR's tree is read — files, `git show`, `git ls-files` — and nothing in it is imported, required or executed.
 * A request to load code from it fails closed.
 */

/** The pull request's checkout, resolved; the trees this process must not take code from. */
export interface PrCheckout {
  /** The real path of the checkout: what the gate reads as the project. */
  readonly dir: string;
}

const refuse = (message: string): CliError => new CliError("gate", "gate.pr-code-refused", message);

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Whether `path` is `dir` or lies under it (both real paths). */
function isWithin(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** What names a place a Node process loads code from, in the variables that steer the loader. */
function loaderPlacesOf(env: NodeJS.ProcessEnv): readonly string[] {
  const options = env.NODE_OPTIONS ?? "";
  const path = (env.NODE_PATH ?? "").split(delimiter);
  return [options, ...path].filter((one) => one !== "");
}

/**
 * The places the running CLI was loaded from, as real paths: its own module and the entry script.
 * `process.argv[1]` is the `agboss` executable of the trusted install.
 */
const loadedFrom = (): readonly string[] =>
  [fileURLToPath(import.meta.url), process.argv[1]].flatMap((file) =>
    file === undefined || file === "" ? [] : [real(file)],
  );

/**
 * The checkout `--pr` names, after the trust refusals: it is a folder; the running CLI, its entry script and
 * the loader variables are not in it; `--application` (a request to load a module of the tree) is refused.
 * Without `--pr` the gate is the old one — it loads the application from the tree it runs in.
 */
export function prCheckoutOf(
  context: CommandContext,
  loaded: readonly string[] = loadedFrom(),
): PrCheckout | undefined {
  const given = textOption(context.values, "pr");
  if (given === undefined) return undefined;
  const dir = real(resolve(context.io.cwd, given));
  try {
    if (!statSync(dir).isDirectory()) throw new Error("not a folder");
  } catch {
    throw refuse(`--pr ${given}: not a folder — pass the pull request's checkout`);
  }
  if (textOption(context.values, "application") !== undefined)
    throw refuse(
      "--pr reads the pull request's tree as data and loads none of its code: --application names a module of it to load. The stages that load the application run in the pull request's own checkout, after the trust checks",
    );
  if (loaded.some((file) => isWithin(dir, file)))
    throw refuse(
      `the running CLI is loaded from inside the pull request's tree (${dir}): run the gate from the trusted checkout of the base branch, with its own npm ci`,
    );
  if (
    [process.env, context.io.env].some((env) =>
      loaderPlacesOf(env).some((text) => text.includes(dir)),
    )
  )
    throw refuse(
      `NODE_OPTIONS or NODE_PATH names the pull request's tree (${dir}): the CLI would load code from it`,
    );
  // a `git` under the tree on PATH is never the one that reads it
  refuseCodeFrom(dir);
  return { dir };
}
