import type { ChildClaims } from "../app/remote/child-eligibility.js";
import type { InstanceExperiments } from "./instance-experiments.js";

/** What the instance's experiments make of its claims (#1665): a canary's own pins alone, no profile it cannot build. */
export const claimsOf = ({
  isCanary,
  experiments,
}: {
  readonly isCanary?: boolean | undefined;
  readonly experiments?: Pick<InstanceExperiments, "candidates" | "pinnedProfiles"> | undefined;
}): ChildClaims => ({
  isCanary,
  profiles: experiments?.pinnedProfiles,
  builtProfiles: () => experiments?.candidates.profiles ?? [],
  withoutProfiles: () => experiments?.candidates.unavailable ?? [],
});
