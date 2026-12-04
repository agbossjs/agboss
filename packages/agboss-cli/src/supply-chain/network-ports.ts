import { join } from "node:path";
import { getTrustedRoot } from "@sigstore/tuf";
import type { Fetched, SupplyChainPorts } from "./verify-package.js";

/**
 * The ports the CLI hands the supply-chain stage (#1485): npm's attestation endpoint through `fetch`, and the
 * Sigstore trusted root through TUF with its cache in `<project>/.agboss/tuf` (key rotation of Fulcio and Rekor
 * arrives as a TUF update, not a release of this CLI). Only `agboss gate run protected|release` reaches them;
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

/** The ports of a project at `root`. */
export const networkPorts = (root: string): SupplyChainPorts => ({
  fetchAttestations,
  trustedRoot: () => getTrustedRoot({ cachePath: join(root, ".agboss", "tuf") }),
  now: () => new Date(),
});
