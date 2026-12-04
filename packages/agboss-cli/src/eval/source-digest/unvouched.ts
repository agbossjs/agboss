import { builtinModules } from "node:module";
import type { NodesClosure } from "../../analysis/closure-types.js";
import { problemOf, type ProblemRun } from "./types.js";

/**
 * What the code behind a signed item reaches that no digest of text can vouch for (#1467): a module that reads a file or the
 * network. What a case's helper reads from disk or a server is not in the closure's text, so a pull request could change it
 * and leave the digest as it was. A file the item names as data (a cassette, a prompt, a `fileFrom`) is hashed on its own and
 * is not read through code.
 */

/** The Node modules a closure may use: they hold no file, no network, no process, no way to load code. Every other built-in module is refused. */
const PURE_BUILTINS: ReadonlySet<string> = new Set([
  "path",
  "path/posix",
  "path/win32",
  "url",
  "util",
  "assert",
  "assert/strict",
  "events",
  "buffer",
  "string_decoder",
  "querystring",
  "punycode",
  "crypto",
  "timers",
  "timers/promises",
]);

/** The packages that are a client of a file or a server: refused by name (a dependency is the lockfile's, but these are what a case would read through). */
const CLIENT_PACKAGES: ReadonlySet<string> = new Set([
  "undici",
  "axios",
  "got",
  "node-fetch",
  "ky",
  "superagent",
  "ws",
]);

/** The built-in modules by their bare names: `node:sqlite`, `node:test` and `node:sea` exist only with the prefix. */
const BUILTINS: ReadonlySet<string> = new Set(
  builtinModules.map((one) => one.replace(/^node:/, "")),
);

/** The module of an external line `module#name`. */
const moduleOf = (line: string): string => (line.split("#")[0] ?? line).replace(/^node:/, "");

/** Why a closure is not to be vouched for: what the walk refused, and the modules and globals that read outside the text. */
export function unvouchedOf(
  closure: Pick<NodesClosure, "reasons" | "externals">,
): readonly string[] {
  const reaching = closure.externals.filter((line) => {
    const module = moduleOf(line);
    // a `node:` name that is no built-in this Node knows is not a package either: it is refused
    const isNodeOnly = line.startsWith("node:") && !PURE_BUILTINS.has(module);
    return (
      line.startsWith("global#") ||
      isNodeOnly ||
      CLIENT_PACKAGES.has(module) ||
      (BUILTINS.has(module) && !PURE_BUILTINS.has(module))
    );
  });
  return [
    ...closure.reasons,
    ...reaching.map(
      (line) =>
        `ambient-io: the code reaches ${line}, which reads a file or the network: what it reads is not in the digest`,
    ),
  ];
}

/** Notes every reason a closure is not to be vouched for as a problem of `file`, named by `item`. */
export function noteUnvouched(
  run: ProblemRun,
  file: string,
  item: string,
  closure: Pick<NodesClosure, "reasons" | "externals">,
): void {
  for (const reason of unvouchedOf(closure)) problemOf(run, file, `${item}: ${reason}`);
}
