import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "dotenv";

/**
 * The project's `.env` (#1318): the one local file of model keys and `defineEnv` values, read from the
 * folder of the `package.json` that holds the application — never from the working directory, which
 * in a monorepo is not the project. A variable the process already has wins (dotenv's rule); there is
 * no `.env.<name>` sprawl: the profile (`--profile`) picks settings, `defineEnv` names the variables.
 */

/** The folder of the nearest `package.json` from `from` up; undefined when there is none. */
export function packageDirOf(from: string): string | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * What a project's `.env` may never set: the variables that say which CI runs the command and why (a committed
 * `GITHUB_EVENT_NAME=pull_request` would talk a protected gate into skipping suites), the framework's own
 * (`AGBOSS_*`: the registry pin `AGBOSS_SIGNERS_ROOT`, `AGBOSS_SSH_KEYGEN`, the VCR mode), and the places and
 * programs the trust model reads from (`HOME`, `XDG_*`, `APPDATA`, `PATH`, `SSH_*`, `GIT_*`, the loaders'
 * `NODE_*`, `LD_*`, `DYLD_*`), and what points the traffic or the clock elsewhere — a proxy (`HTTP_PROXY`,
 * `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`), a certificate authority (`SSL_CERT_FILE`, `SSL_CERT_DIR`) and the
 * time zone (`TZ`). A `.env` is written by the change under review. What the application declares
 * with `defineEnv` and its provider keys still come from it; the trust and trigger code reads the process's own
 * environment only (`CliIo.trustedEnv`).
 */
const TRIGGER_VARIABLE =
  /^(?:AGBOSS_.*|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|TZ|XDG_.*|APPDATA|LOCALAPPDATA|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|PATH|PATHEXT|SSH_.*|GIT_.*|NODE_.*|LD_.*|DYLD_.*|CI|GITHUB_.*|GITLAB_.*|BUILDKITE.*|CIRCLECI|CIRCLE_.*|TF_BUILD|JENKINS_URL|TEAMCITY_VERSION|DRONE.*|TRAVIS.*)$/i;

/** Whether the project's `.env` may not set a variable of this name. */
export const isTriggerVariable = (name: string): boolean => TRIGGER_VARIABLE.test(name);

/**
 * Adds the variables of `<package dir>/.env` that `env` lacks, except the denied ones (`warn` names
 * each); returns the file read, if any.
 */
export function loadProjectEnv(
  env: NodeJS.ProcessEnv,
  applicationFile: string,
  warn?: (line: string) => void,
): string | undefined {
  const dir = packageDirOf(dirname(applicationFile));
  if (dir === undefined) return undefined;
  const file = join(dir, ".env");
  if (!existsSync(file)) return undefined;
  for (const [key, value] of Object.entries(parse(readFileSync(file)))) {
    if (isTriggerVariable(key)) {
      warn?.(
        `${file}: ${key} is ignored — this variable is read from the process's own environment only`,
      );
      continue;
    }
    env[key] ??= value;
  }
  return file;
}
