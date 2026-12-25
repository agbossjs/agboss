/** The keys of `@Application({ reflection })` (#1664): the list is held equal to `keyof` its options type (see `option-keys.ts`). */
import type { ReflectionPolicyConfig } from "../../reflection/policy.js";
import { optionKeys } from "../option-keys.js";

export const REFLECTION_KEYS = optionKeys<ReflectionPolicyConfig>()([
  "enabled",
  "rollupTtl",
  "bucketWindow",
  "anomalyReservoirPerBucket",
  "anomalyTtl",
  "stalledPauseAfter",
  "repeatAfter",
  "judges",
  "scoreLease",
  "maxCertificateAge",
]);
