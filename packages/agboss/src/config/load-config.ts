import { loadProfiles } from "./config-files.js";
import { foldedConfigOf, type FoldedConfig } from "./fold-config.js";
import { selectedProfilesOf, withCandidateOf, type ProfileSelection } from "./profile-names.js";

/** Which profiles an application is built with. */
export interface ProfileChoice {
  /** The profiles, layered left to right: `"prod"`, `"prod,economy"`, `["prod", "economy"]`. */
  readonly profile?: ProfileSelection | undefined;
  /** What none named falls back to: `dev` for `createApp` and the CLI, `test` for `testWith`. */
  readonly defaultProfile: string;
  /** The profile of an experiment's variant (#1665), layered over the others. */
  readonly candidateProfile?: ProfileSelection | undefined;
}

/**
 * The selected profiles — `src/config/<name>.config.ts|yaml` next to the application file, `base`
 * first — folded into one config. An unknown named profile, a duplicate file or a file that is no
 * valid profile fails here, before anything is assembled.
 */
export async function foldedConfigFor(
  source: string | undefined,
  choice: ProfileChoice,
): Promise<FoldedConfig> {
  const selected = withCandidateOf(
    selectedProfilesOf(choice.profile, choice.defaultProfile),
    choice.candidateProfile,
  );
  return foldedConfigOf(selected.names, await loadProfiles(source, selected));
}
