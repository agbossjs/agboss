import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cacheEntryProblemOf,
  type EvalCacheAttestationFile,
  type JudgeGateStore,
} from "@agboss/core/internal";
import { noteWritten } from "./vouched-cache.js";

/**
 * The file store of verdicts in `.agboss/eval-cache/`. With `attested` (a pull request's, #863 part C) it is read-only and
 * reads only what the attestation lists, the raw bytes held to the signed digest before they are parsed.
 */
export function storeOf(
  root: string,
  ttlMs: number,
  attested?: EvalCacheAttestationFile,
  isReadOnly = false,
): JudgeGateStore {
  const dir = join(root, ".agboss", "eval-cache");
  return {
    ttlMs,
    now: new Date(),
    read: (key: string): unknown => {
      try {
        const bytes = readFileSync(join(dir, key));
        if (attested !== undefined && cacheEntryProblemOf(attested, key, bytes) !== undefined)
          return undefined;
        return JSON.parse(bytes.toString("utf8")) as unknown;
      } catch {
        return undefined;
      }
    },
    write: (key: string, entry: unknown): void => {
      if (attested !== undefined || isReadOnly) return;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const text = `${JSON.stringify(entry, null, 2)}\n`;
      writeFileSync(join(dir, key), text, { mode: 0o600 });
      noteWritten(root, key, text);
    },
  };
}
