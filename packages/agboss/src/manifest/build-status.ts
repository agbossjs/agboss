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

/** What start and the health report say of one sealed `@agboss/*` package: names, versions, a commit, never a path. */
export interface PackageProvenanceSummary {
  readonly name: string;
  readonly version: string;
  readonly status: "verified" | "overridden";
  readonly commitHash: string;
  readonly overrideReason?: string;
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
  /**
   * The manifest this build was checked with (#1758), absolute: the process of an isolated child is checked against the same one.
   * Never in a log line, an error or the health report. Absent when no manifest was found.
   * @internal
   */
  readonly manifestPath?: string;
  /** The sealed model of each slot of the active profile: what the wire guard compares a served snapshot to. */
  readonly models?: ProfileManifest["models"];
  /** The `@agboss/*` packages the gate verified and sealed (#1485): the commit each was built from and whether a signed override stands for it. */
  readonly packages?: readonly PackageProvenanceSummary[];
}

/** A start with no manifest and nothing to hold it to. */
export const UNATTESTED_BUILD: StartedBuild = { status: BuildStatus.Unattested };
