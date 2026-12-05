import type { GatesPolicy, Trigger } from "./gates-policy.js";

/** A stage of the gate this version does not run yet, and when the policy asks for it. */
const UNRUN_STAGES: readonly {
  readonly stage: string;
  readonly isAsked: (policy: GatesPolicy, trigger: Trigger) => boolean;
}[] = [
  // an attestation needs the manifest of a build: with no `build:` in the policy there is none to sign
  {
    stage: "attest",
    isAsked: (policy, trigger) =>
      policy.gates?.[trigger]?.attest !== undefined && policy.build === undefined,
  },
];

/** A protected ref or a release: the triggers whose attestation and provenance are not optional. */
export const isProtected = (trigger: Trigger): boolean =>
  trigger === "protected" || trigger === "release";

/**
 * The stages the policy and the trigger ask for that this version of the CLI does not run yet: each
 * lands with its wave and is named here, never silently passed.
 */
export const pendingStagesOf = (policy: GatesPolicy, trigger: Trigger): readonly string[] =>
  UNRUN_STAGES.filter((one) => one.isAsked(policy, trigger)).map((one) => one.stage);
