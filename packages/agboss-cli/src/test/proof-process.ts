import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

/**
 * How the process of the proofs is started (#1625): an action's own code runs in it, unmocked, so it is given nothing that
 * leads out. Its environment is a list of variables known to be harmless (a denied list would miss the next credential), its
 * home and temporary folders are the proof's own, and Node's permission model lets it write there alone and load no native
 * addon. What the permission model leaves open (sockets before Node 25, other processes, `node:sqlite`) `seal.ts` closes.
 */

/** The variables of the caller the proofs may see: how to find programs, the language, the time zone, the colours. */
const HARMLESS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "CI",
]);

export const isHarmless = (name: string): boolean => {
  const upper = name.toUpperCase();
  return HARMLESS.has(upper) || upper.startsWith("LC_");
};

/** The folders of a proof's process, all inside the one it may write to. */
const foldersIn = (dir: string) => ({ home: join(dir, "home"), temporary: join(dir, "tmp") });

/** The environment of the proofs' process: the harmless variables of `env`, and folders of its own; makes the folders. */
export function sealedEnvOf(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const { home, temporary } = foldersIn(dir);
  mkdirSync(home);
  mkdirSync(temporary);
  return {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => isHarmless(name))),
    // where SDKs look for a credentials file, and where everything writes what it does not keep
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    XDG_CONFIG_HOME: home,
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    NODE_ENV: "test",
  };
}

/** The arguments of `node` that restrict the process: it reads everywhere, writes in `dir` and loads no native addon. */
export const permissionsOf = (dir: string): readonly string[] => [
  "--permission",
  "--allow-fs-read=*",
  // the folder as named and as it is: a temporary folder is often behind a symbolic link
  ...new Set([dir, realpathSync(dir)].map((one) => `--allow-fs-write=${join(one, "/")}`)),
  // the TypeScript loader compiles in a worker and a process of its own, started before the seal; the project's code gets neither
  "--allow-child-process",
  "--allow-worker",
  "--disable-warning=SecurityWarning",
];
