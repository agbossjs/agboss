import type { NodesClosure } from "../../analysis/closure-types.js";
import { problemOf, type Run } from "./types.js";

/**
 * What the code behind a signed item reaches that no digest of text can vouch for (#1467): a module that reads a file or the
 * network. What a case's helper reads from disk or a server is not in the closure's text, so a pull request could change it
 * and leave the digest as it was. A file the item names as data (a cassette, a prompt, a `fileFrom`) is hashed on its own and
 * is not read through code.
 */

const IO_MODULES: ReadonlySet<string> = new Set([
  "fs",
  "fs/promises",
  "http",
  "https",
  "http2",
  "net",
  "tls",
  "dgram",
  "dns",
  "dns/promises",
  "child_process",
  "module",
  "vm",
  "undici",
  "axios",
  "got",
  "node-fetch",
  "ky",
  "superagent",
  "ws",
]);

/** The module of an external line `module#name`. */
const moduleOf = (line: string): string => (line.split("#")[0] ?? line).replace(/^node:/, "");

/** Why a closure is not to be vouched for: what the walk refused, and the modules and globals that read outside the text. */
export function unvouchedOf(
  closure: Pick<NodesClosure, "reasons" | "externals">,
): readonly string[] {
  const reaching = closure.externals.filter(
    (line) => IO_MODULES.has(moduleOf(line)) || line.startsWith("global#"),
  );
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
  run: Run,
  file: string,
  item: string,
  closure: Pick<NodesClosure, "reasons" | "externals">,
): void {
  for (const reason of unvouchedOf(closure)) problemOf(run, file, `${item}: ${reason}`);
}
