import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { getTrustedRoot } from "@sigstore/tuf";
import type { Fetched, SupplyChainPorts } from "./verify-package.js";

/**
 * The ports the CLI hands the supply-chain stage (#1485): npm's attestation endpoint through `fetch`, and the
 * Sigstore trusted root through TUF with its cache in the user's own cache folder, never in the project: the project
 * is what is being checked, and a trust anchor a change under review can write is no anchor (a folder inside it
 * is refused, and a fresh temporary one, started from the root embedded in the library, takes its place). Key
 * rotation of Fulcio and Rekor arrives as a TUF update, not a release of this CLI. Only `agboss gate run protected|release` reaches them;
 * `check`, `gate check` and an application's start never do (AC4).
 */

const TIMEOUT_MS = 30_000;
/** An attestation response is a few kilobytes: far more is not one. */
const MAX_BYTES = 4 * 1024 * 1024;

/** `fetch` of one attestations URL: `absent` for a 404, `failed` (with a status or a kind, no text of the answer) otherwise. */
async function fetchAttestations(url: string): Promise<Fetched> {
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 404) return { kind: "absent" };
    if (response.status !== 200)
      return { kind: "failed", reason: `HTTP ${String(response.status)}` };
    const text = await response.text();
    if (text.length > MAX_BYTES) return { kind: "failed", reason: "the answer is too large" };
    return { kind: "found", body: JSON.parse(text) as unknown };
  } catch (error) {
    return {
      kind: "failed",
      reason: error instanceof SyntaxError ? "the answer is not JSON" : "network error",
    };
  }
}

/** Whether `path` is `root` or inside it. */
const isInside = (path: string, root: string): boolean => {
  const from = relative(resolve(root), resolve(path));
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
};

/**
 * Where the TUF cache lives: `<cache home>/agboss/tuf` for the user (`XDG_CACHE_HOME`, else `~/.cache`); a fresh
 * temporary folder where that is inside the project at `root` or there is no absolute cache home.
 */
export function tufCacheOf(
  root: string,
  env: NodeJS.ProcessEnv,
  home: string,
  temp: () => string,
): string {
  const base =
    env.XDG_CACHE_HOME !== undefined && isAbsolute(env.XDG_CACHE_HOME)
      ? env.XDG_CACHE_HOME
      : join(home, ".cache");
  const cache = join(base, "agboss", "tuf");
  return isAbsolute(cache) && !isInside(cache, root) ? cache : temp();
}

/** The ports of a project at `root`. */
export const networkPorts = (root: string): SupplyChainPorts => ({
  fetchAttestations,
  trustedRoot: async () => {
    // the fresh temporary cache lives for this one fetch: the root it returns is a value, not a path
    let temporary: string | undefined;
    try {
      return await getTrustedRoot({
        cachePath: tufCacheOf(root, process.env, homedir(), () => {
          temporary = mkdtempSync(join(tmpdir(), "agboss-tuf-"));
          return temporary;
        }),
      });
    } finally {
      if (temporary !== undefined) rmSync(temporary, { recursive: true, force: true });
    }
  },
  now: () => new Date(),
});
