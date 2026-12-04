import type { ProfileManifest } from "./manifest-types.js";

/**
 * What an instance knows of its build (#1461): kept free of imports that read files or keys, so the root
 * entry's graph — the guard of a served snapshot, the health report — carries only this.
 */

/** Where an instance stands. */
export enum BuildStatus {
  /** The manifest and its attestation verified and the running build matches it. */
  Attested = "attested",
  /** Nothing holds the build to a manifest: Day 0, or a profile the gate does not attest. */
  Unattested = "unattested",
  /** Unattested on purpose: the override variable carried a reason. */
  Overridden = "overridden",
}

/** What the instance knows of its build once started. */
export interface StartedBuild {
  readonly status: BuildStatus;
  /** The `manifestHash` of an attested build; none otherwise (the fallback identity is the workflow's `configHash`). */
  readonly buildId?: string;
  /** The override's reason, as recorded (one line, bounded). */
  readonly reason?: string;
  /** What did not match, for an overridden start: names only. */
  readonly problems?: readonly string[];
  /** The sealed model of each slot of the active profile: what the wire guard compares a served snapshot to. */
  readonly models?: ProfileManifest["models"];
}

/** A start with no manifest and nothing to hold it to. */
export const UNATTESTED_BUILD: StartedBuild = { status: BuildStatus.Unattested };
