import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AssembledApplication } from "../application/assemble.js";
import { APP_DEFAULT_PROFILE, selectedProfilesOf } from "../config/profile-names.js";
import {
  BuildCode,
  BuildError,
  BuildNotAttestedError,
  OVERRIDE_VARIABLE,
  type BuildProblem,
} from "./build-error.js";
import { manifestHashOf } from "./manifest-hash.js";
import { problemsOf } from "./build-problems.js";
import { profileKeyOf } from "./manifest-profile.js";
import { provenanceSummaryOf } from "./package-provenance.js";
import { BuildStatus, UNATTESTED_BUILD, type StartedBuild } from "./build-status.js";
import { MANIFEST_FILE, MANIFEST_FORMAT_VERSION, type BuildManifest } from "./manifest-types.js";

/**
 * What start does with the build manifest (#1461, ADR-0042). Reads only what the build carries: no network,
 * no key to fetch, so an attested build restarts after its signer was retired. Where `AGBOSS_SIGNERS_ROOT`
 * is set a missing manifest or an unattested active profile fails closed; where it is not, a manifest that
 * seals `policyAttestedProfiles` is still honoured, and a project with no manifest starts as it always did.
 */

/** A sealed entry is a profile or an exact combination: any shared member holds the active selection to the list. */
const isHeldBy = (sealed: readonly string[], components: readonly string[]): boolean =>
  sealed.some((entry) => entry.split(",").some((name) => components.includes(name)));

/** What start reads of its surroundings. */
export interface BuildCheckInput {
  readonly assembled: AssembledApplication;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** The program's entry file (`process.argv[1]`): its directory is searched for the manifest. */
  readonly entry?: string | undefined;
  /** No manifest is looked for, named or not (#1758). It lets no build through: with pinned signers a missing manifest is refused. */
  readonly hasNoManifest?: boolean | undefined;
}

const MAX_REASON = 200;

/** The override's reason: one line of printable text, bounded; a switch with no reason is refused. */
export function overrideReasonOf(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env[OVERRIDE_VARIABLE];
  if (raw === undefined || raw === "") return undefined;
  const reason = raw.replace(/\p{Cc}+/gu, " ").trim();
  if (reason === "")
    throw new BuildError(
      BuildCode.OverrideInvalid,
      `${OVERRIDE_VARIABLE} is set with no reason — name why this build starts unattested`,
    );
  return reason.slice(0, MAX_REASON);
}

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

/** The manifest file: the named path, else beside the program's entry, else in the working directory. */
function manifestPathOf(input: BuildCheckInput): string | undefined {
  const { env, entry } = input;
  const cwd = input.cwd ?? process.cwd();
  const named = env.AGBOSS_MANIFEST_PATH;
  if (isSet(named)) return path.resolve(cwd, named);
  const inCwd = path.join(cwd, MANIFEST_FILE);
  const candidates =
    entry === undefined
      ? [inCwd]
      : [path.join(path.dirname(path.resolve(cwd, entry)), MANIFEST_FILE), inCwd];
  return candidates.find((one) => existsSync(one));
}

/** The manifest file as read, of whatever format it says it has. */
async function writtenManifestOf(file: string): Promise<Partial<BuildManifest>> {
  let parsed: unknown;
  try {
    // Stryker disable next-line StringLiteral: equivalent: `JSON.parse` reads a Buffer as its UTF-8 text
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new BuildError(BuildCode.ManifestInvalid, `${MANIFEST_FILE} is not readable JSON`);
  }
  const manifest = parsed as Partial<BuildManifest> | null;
  if (manifest === null || typeof manifest.profiles !== "object")
    throw new BuildError(BuildCode.ManifestInvalid, `${MANIFEST_FILE} is not a build manifest`);
  return manifest;
}

/**
 * The manifest in the format this version reads. Another format is refused whatever the override says: nothing in it
 * can be compared, so there is no list of differences a reason could stand for.
 */
function readableManifestOf(written: Partial<BuildManifest>): BuildManifest {
  if (written.formatVersion === MANIFEST_FORMAT_VERSION) return written as BuildManifest;
  throw new BuildError(
    BuildCode.FormatUnsupported,
    `${MANIFEST_FILE} has format ${String(written.formatVersion)}, this version reads ${String(MANIFEST_FORMAT_VERSION)}: ` +
      "build and attest again with this version (`agboss gate run <trigger>` of the trigger that attests the profile; " +
      `\`agboss build\` alone writes it unsigned). ${OVERRIDE_VARIABLE} does not let a manifest of another format through`,
  );
}

/** Whether a manifest of any format says the gate attests other profiles only; one that does not say it holds every profile. */
const isForOthers = (sealed: unknown, components: readonly string[]): boolean =>
  Array.isArray(sealed) &&
  sealed.every((one) => typeof one === "string") &&
  !isHeldBy(sealed, components);

const problem = (code: BuildCode, message: string): BuildProblem => ({ code, message });

/**
 * The start check. Resolves with where the instance stands, or throws `BuildNotAttestedError` (fail closed) —
 * unless the override variable carries a reason, which is recorded in the result.
 */
export async function checkBuildAtStart(input: BuildCheckInput): Promise<StartedBuild> {
  const reason = overrideReasonOf(input.env);
  const pinned = isSet(input.env.AGBOSS_SIGNERS_ROOT);
  const file = input.hasNoManifest === true ? undefined : manifestPathOf(input);
  if (file !== undefined) return checkedManifest(input, file, { pinned, reason });
  if (!pinned) return UNATTESTED_BUILD;
  return refused(
    [
      problem(
        BuildCode.ManifestMissing,
        `${MANIFEST_FILE} is missing while AGBOSS_SIGNERS_ROOT is set`,
      ),
    ],
    reason,
  );
}

/** The start with a manifest at hand: held to it when the root is pinned or the profile is one the gate attests. */
async function checkedManifest(
  input: BuildCheckInput,
  file: string,
  { pinned, reason }: { readonly pinned: boolean; readonly reason: string | undefined },
): Promise<StartedBuild> {
  const written = await writtenManifestOf(file);
  const key = profileKeyOf(input.assembled);
  const components = selectedProfilesOf(
    input.assembled.profileSelection,
    APP_DEFAULT_PROFILE,
  ).names;
  // read before the format: an old manifest beside a profile the gate does not attest stops nothing
  if (!pinned && isForOthers(written.policyAttestedProfiles, components)) return UNATTESTED_BUILD;
  const manifest = readableManifestOf(written);
  const sealed = manifest.policyAttestedProfiles;
  if (!sealed.includes(key))
    return refused(
      [
        problem(
          BuildCode.ProfileNotAttested,
          `profile "${key}" is not attested (the gate attests ${sealed.join(", ") || "none"})`,
        ),
      ],
      reason,
      file,
    );
  const surroundings = {
    entry: input.entry,
    assembled: input.assembled,
    env: input.env,
    cwd: input.cwd ?? process.cwd(),
  };
  const found = await problemsOf(manifest, path.dirname(file), surroundings, key);
  if (found.length > 0) return refused(found, reason, file);
  const packages = provenanceSummaryOf(manifest.packageProvenance);
  return {
    status: BuildStatus.Attested,
    buildId: manifestHashOf(manifest),
    manifestPath: file,
    // Stryker disable next-line OptionalChaining: equivalent: `problemsOf` found no problem, so the manifest holds the profile
    models: manifest.profiles[key]?.models ?? {},
    ...(packages.length === 0 ? {} : { packages }),
  };
}

/** A build that does not match: refused, or started unattested for `reason`; `manifestPath` is the manifest it was held to, if any. */
function refused(
  found: readonly BuildProblem[],
  reason: string | undefined,
  manifestPath?: string,
): StartedBuild {
  if (reason === undefined) throw new BuildNotAttestedError(found);
  return {
    status: BuildStatus.Overridden,
    reason,
    problems: found.map((one) => one.message),
    ...(manifestPath === undefined ? {} : { manifestPath }),
  };
}
