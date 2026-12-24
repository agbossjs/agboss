import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isHarmless } from "../test/proof-process.js";
import type { ToolEntry } from "./tool-schemas.js";

/**
 * The variables of a tool call's process (#1625). A client starts the server with everything its own shell has; a call runs
 * the project's code, which has no business with most of it. A variable goes in when the command needs it to run at all, when
 * the CLI or a cloud SDK reads it by itself, or when a file of the project names it — in code, in a config or in a `.env`
 * file. A command that is offline gets no cloud credential the project does not name.
 */

/** What programs find their folders by. */
const SYSTEM = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMDRIVE",
  "COMSPEC",
  "NODE_ENV",
]);

/** What the framework and its commands read: their own variables, and which CI run this is (never its token). */
const isOurs = (name: string): boolean =>
  name.startsWith("AGBOSS_") ||
  name.startsWith("XDG_") ||
  (name.startsWith("GITHUB_") && !name.includes("TOKEN"));

/** What an SDK or Node itself reads to get out, named in no project: the proxy, the certificates, a cloud's identity. */
const OUTBOUND =
  /^(?:(?:HTTPS?|ALL|NO)_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_(?:FILE|DIR)|(?:AWS|AZURE|GOOGLE|OTEL)_\w+)$/iu;

function isNeeded(name: string, { spec }: Pick<ToolEntry, "spec">): boolean {
  return (
    isHarmless(name) ||
    SYSTEM.has(name.toUpperCase()) ||
    isOurs(name) ||
    (spec.environmentVariables ?? []).some((one) => one.name === name) ||
    (spec.network !== "offline" && OUTBOUND.test(name))
  );
}

const SKIPPED = new Set(["node_modules", "dist", "coverage"]);
const NAMES_VARIABLES = /^\.env|\.(?:[cm]?[jt]sx?|json|ya?ml)$/u;
/** A larger file is data. */
const LARGEST = 1024 * 1024;

/** The project a call in `cwd` works on: the nearest folder with a `package.json`, else `cwd` itself. */
export function projectFolderOf(cwd: string): string {
  for (let folder = cwd; ; folder = dirname(folder)) {
    if (existsSync(join(folder, "package.json"))) return folder;
    if (dirname(folder) === folder) return cwd;
  }
}

/** The files of the project a variable is named in: code, configs and `.env` files. */
function* filesOf(folder: string): Generator<string> {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED.has(entry.name) && !entry.name.startsWith(".")) yield* filesOf(path);
    } else if (entry.isFile() && NAMES_VARIABLES.test(entry.name) && statSync(path).size <= LARGEST)
      yield path;
  }
}

const escaped = (name: string): string => name.replace(/[^\w]/gu, "\\$&");

/** The names among `names` that `text` holds as whole words. */
export function namedIn(text: string, names: Iterable<string>): string[] {
  const all = [...names].map(escaped);
  if (all.length === 0) return [];
  return [...text.matchAll(new RegExp(`(?<!\\w)(?:${all.join("|")})(?!\\w)`, "gu"))].map(
    ([name]) => name,
  );
}

/** The variables of `env` a call on the project in `folder` gets, and the names of the ones it does not. */
export function environmentOf(
  env: NodeJS.ProcessEnv,
  entry: Pick<ToolEntry, "spec">,
  folder: string,
): { readonly env: NodeJS.ProcessEnv; readonly withheld: readonly string[] } {
  const withheld = new Set(Object.keys(env).filter((name) => !isNeeded(name, entry)));
  for (const file of filesOf(folder)) {
    if (withheld.size === 0) break;
    for (const name of namedIn(readFileSync(file, "utf8"), withheld)) withheld.delete(name);
  }
  return {
    env: Object.fromEntries(Object.entries(env).filter(([name]) => !withheld.has(name))),
    withheld: [...withheld],
  };
}
