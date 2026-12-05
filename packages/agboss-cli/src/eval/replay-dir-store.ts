import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import {
  cacheEntryProblemOf,
  JudgeGateTrigger,
  type EvalCacheAttestationFile,
  type ReplayStore,
} from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";
import { MAX_ENTRY_BYTES } from "./replay-store.js";

/**
 * A replay cache folder named on the command line (`eval rescore-baseline --from-cache <dir>`, #863, #871), read and never
 * written: flat entries by their exact names, a link in a file's place never followed, an oversize file no entry — as the
 * project's own store reads them; every entry is then checked by the core against its key, payload, manifest and age. The
 * folder itself must be no link: a link would point the cache anywhere.
 */

const NAME = /^replay-(?:step|run|judge|last-run|last-judge)-[0-9a-f]{32}\.json$/u;

/** The read-only store over `dir`; a link or no folder is refused. With `attested`, a file it does not list or that changed since is no entry. */
export function replayDirStoreOf(dir: string, attested?: EvalCacheAttestationFile): ReplayStore {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    throw new CliError("usage", "eval.rescore-cache-missing", `no cache folder at ${dir}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new CliError(
      "usage",
      "eval.rescore-cache-link",
      `refusing to read ${dir}: it is a symbolic link or not a folder; nothing was read`,
    );
  return {
    read: (file) => {
      if (!NAME.test(file)) return undefined;
      try {
        const path = join(dir, file);
        const one = lstatSync(path);
        if (!one.isFile() || one.size > MAX_ENTRY_BYTES) return undefined;
        const bytes = readFileSync(path);
        if (attested !== undefined && cacheEntryProblemOf(attested, file, bytes) !== undefined)
          return undefined;
        return JSON.parse(bytes.toString("utf8")) as unknown;
      } catch {
        return undefined;
      }
    },
    write: () => undefined,
  };
}

/**
 * The store a rescore reads verdicts from. The project's own cache, and every pull request, keep the session's store — the
 * attested one, whose reads are held to the signed digests; a pull request that names another folder is refused. Another folder
 * for a person's own run is read read-only, and through the attestation when there is one: an entry it does not list, or one
 * changed since, is no entry.
 */
export function rescoreStoreOf(how: {
  readonly trigger: JudgeGateTrigger;
  readonly dir: string;
  readonly own: string;
  readonly attested: EvalCacheAttestationFile | undefined;
  readonly sessionStore: ReplayStore;
}): ReplayStore {
  const isOwn = isSameFolder(how.dir, how.own);
  if (how.trigger === JudgeGateTrigger.PullRequest && !isOwn)
    throw new CliError(
      "usage",
      "eval.rescore-cache-unattested",
      "a pull request rescores only from the project's own attested cache: --from-cache names another folder",
    );
  return isOwn || how.trigger === JudgeGateTrigger.PullRequest
    ? how.sessionStore
    : replayDirStoreOf(how.dir, how.attested);
}

function isSameFolder(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}
