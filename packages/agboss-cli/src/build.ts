import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  canonicalDigest,
  canonicalProfileKeyOf,
  inventoryOf,
  MANIFEST_FILE,
  MANIFEST_FORMAT_VERSION,
  manifestHashOf,
  profileKeyOf,
  profileManifestOf,
  RUNTIME_COMPILER_OPTIONS,
  runtimeArtifactDigestOf,
  sha256Hex,
  type BuildManifest,
  type PackageProvenance,
  type ProfileManifest,
} from "@agboss/core/internal";
import { componentDigestsOf } from "./analysis/source-digest.js";
import { certificateWarningsOf } from "./build-certificates.js";
import { openProjectSource } from "./cli/project-source.js";
import { applicationPathOf } from "./cli/application-path.js";
import { assembleApplication, loadCliApplication } from "./cli/cli-application.js";
import { flagOption, textOption, type CommandContext, type CommandHandler } from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";
import { readGatesPolicy, type GatesPolicy } from "./cli/gates-policy.js";
import { nearestLockfile } from "./supply-chain/lockfile.js";
import { compilerOptionsOf } from "./eval/project-policy.js";
import { rootOf } from "./eval/surfaces-cli.js";
import { versionsOf } from "./skills/report.js";

/**
 * `agboss build [--out <dir>] [--profile <list>] [--project <dir>] [--no-command]` (#1461, ADR-0042): runs the
 * project's `build.command` of `gates.yaml` (unless `--no-command`), then writes `agboss.manifest.json` into its
 * output directory — per-component source digests, the lockfile's digest, the runtime-affecting compiler
 * options, the inventory of the executable files, and per profile what it resolves (configuration, models,
 * prompts) — and copies `signers.jsonl` beside it. It signs nothing: `gate run` attests it with the
 * attester's key, and the file this writes is unattested until then. No network, no model call, no key.
 */

/** The digest of the nearest lockfile from `root` up; `""` for a project with none. */
function lockfileDigestOf(root: string): string {
  const file = nearestLockfile(root);
  return file === undefined ? "" : sha256Hex(readFileSync(file));
}

/** `@agboss/core`'s version as the project resolves it. */
function coreVersionOf(root: string): string {
  const { coreVersion } = versionsOf(root, root);
  if (coreVersion === undefined)
    throw new CliError("language", "build.no-core", "@agboss/core is not installed in the project");
  return coreVersion;
}

/** The runtime-affecting compiler options, digested (decision 80): never part of a node's digest. */
export function tsconfigDigestOf(root: string): string {
  const options = compilerOptionsOf(root);
  if (options === undefined) return "";
  const kept = Object.fromEntries(
    RUNTIME_COMPILER_OPTIONS.filter((key) => key in options).map((key) => [key, options[key]]),
  );
  return canonicalDigest(kept);
}

/**
 * `policyAttestedProfiles`: the sorted union of every `gates.<trigger>.attest` of `gates.yaml`, whichever trigger
 * runs the build (#1461 decision 106) — so a `staging` build is no build of `production`: `production` is
 * sealed as attested and absent from the profiles this build holds, and start refuses it.
 */
export function attestedProfilesOf(policy: GatesPolicy | undefined): string[] {
  const names = Object.values(policy?.gates ?? {}).flatMap((gate) => gate.attest ?? []);
  return [...new Set(names.map(canonicalProfileKeyOf))].sort();
}

/** `build.command` of `gates.yaml`, run in the project's root; its output goes to stderr. */
function runBuildCommand(context: CommandContext, root: string, command: string): void {
  context.say("running the build command");
  const ran = spawnSync(command, { shell: true, cwd: root, stdio: ["ignore", 2, 2] });
  if (ran.status !== 0)
    throw new CliError(
      "language",
      "build.command-failed",
      `the build command exited ${String(ran.status)}`,
    );
}

/** What the manifest is made of beyond the code: where, and which profiles it seals and attests. */
export interface BuildRequest {
  readonly root: string;
  readonly applicationFile: string;
  /** The output directory, as the policy or `--out` names it. */
  readonly out: string;
  /** The build command to run first; none = the code is built already. */
  readonly command?: string | undefined;
  /** The profile selections to seal (`undefined`: the default one). */
  readonly selections: readonly (string | undefined)[];
  /** The selections the gate attests, sealed as `policyAttestedProfiles` (canonical keys). */
  readonly attested: readonly string[];
  /** The verified provenance of the framework's packages, sealed into the manifest (#1485); none: the manifest holds `null`. */
  readonly packageProvenance?: PackageProvenance;
}

/** A manifest as written. */
export interface WrittenBuild {
  readonly manifest: BuildManifest;
  readonly manifestHash: string;
  readonly manifestFile: string;
  readonly outputDirectory: string;
  /** What the command created: the manifest, `signers.jsonl` when the project has one. */
  readonly created: readonly string[];
  readonly warnings: readonly string[];
}

/** What each selected profile resolves to, by canonical key, and what its live judges lack. */
async function profilesOf(
  context: CommandContext,
  selections: readonly (string | undefined)[],
): Promise<{
  readonly profiles: Record<string, ProfileManifest>;
  readonly warnings: readonly string[];
}> {
  const loaded = await loadCliApplication(context);
  const profiles: Record<string, ProfileManifest> = {};
  const warnings: string[] = [];
  for (const selection of selections) {
    const assembled = await assembleApplication(context, loaded, selection);
    const key = profileKeyOf(assembled);
    profiles[key] = profileManifestOf(assembled);
    warnings.push(...(await certificateWarningsOf(context, assembled, key)));
  }
  return { profiles, warnings };
}

/** A component whose closure may miss code (a dynamic import) has its digest marked incomplete: said, not hidden. */
function incompleteWarningsOf(digests: ReturnType<typeof componentDigestsOf>): string[] {
  const names = [...digests.values()].filter((one) => !one.complete).map((one) => one.className);
  return names.length === 0
    ? []
    : [
        `the source closure of ${names.join(", ")} may miss code (a dynamic import): its digest is marked incomplete`,
      ];
}

/** Writes the manifest of the project's build (the command run first when it has one). */
export async function writeBuild(
  context: CommandContext,
  request: BuildRequest,
): Promise<WrittenBuild> {
  const { root, applicationFile } = request;
  if (request.command !== undefined) runBuildCommand(context, root, request.command);
  const outputDirectory = isAbsolute(request.out) ? request.out : resolve(root, request.out);
  if (!existsSync(outputDirectory))
    throw new CliError(
      "language",
      "build.no-output",
      `the output directory ${relative(root, outputDirectory)} does not exist`,
    );
  const { profiles, warnings } = await profilesOf(context, request.selections);
  const digests = componentDigestsOf(
    openProjectSource({ root, files: [relative(root, applicationFile)] }),
  );
  const files = await inventoryOf(outputDirectory);
  const manifest: BuildManifest = {
    formatVersion: MANIFEST_FORMAT_VERSION,
    coreVersion: coreVersionOf(root),
    lockfileDigest: lockfileDigestOf(root),
    tsconfigDigest: tsconfigDigestOf(root),
    sourceDigests: Object.fromEntries([...digests].map(([name, one]) => [name, one.digest])),
    files,
    runtimeArtifactDigest: runtimeArtifactDigestOf(files),
    policyAttestedProfiles: request.attested,
    profiles,
    // `gate run` seals the framework's verified provenance (#1485); a build on its own leaves the place
    packageProvenance: request.packageProvenance ?? null,
  };
  const manifestFile = join(outputDirectory, MANIFEST_FILE);
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  const signers = join(root, "signers.jsonl");
  const copied = existsSync(signers) ? [join(outputDirectory, "signers.jsonl")] : [];
  for (const target of copied) copyFileSync(signers, target);
  return {
    manifest,
    manifestHash: manifestHashOf(manifest),
    manifestFile,
    outputDirectory,
    created: [manifestFile, ...copied],
    warnings: [...warnings, ...incompleteWarningsOf(digests)],
  };
}

/** The output directory and the command the policy names; `--out` and `--no-command` override them. */
function targetOf(
  context: CommandContext,
  policy: GatesPolicy | undefined,
): { readonly out: string; readonly command?: string } {
  const out = textOption(context.values, "out") ?? policy?.build?.outputDirectory;
  if (out === undefined)
    throw usageError(
      "build",
      "usage.option-missing",
      "no output directory: set build.outputDirectory in gates.yaml or pass --out <dir>",
    );
  const command = flagOption(context.values, "no-command") ? undefined : policy?.build?.command;
  return { out, ...(command === undefined ? {} : { command }) };
}

export const handle: CommandHandler = async (context) => {
  const applicationFile = applicationPathOf(context).file;
  const root = rootOf(context, applicationFile);
  const policy = readGatesPolicy(root);
  const target = targetOf(context, policy);
  const given = textOption(context.values, "profile");
  const attested = attestedProfilesOf(policy);
  // no --profile: every profile the gate attests (the default one when it attests none)
  const selections = given !== undefined ? [given] : attested.length > 0 ? attested : [undefined];
  const written = await writeBuild(context, {
    root,
    applicationFile,
    ...target,
    selections,
    attested,
  });
  const names = Object.keys(written.manifest.profiles).join(", ");
  context.say(
    `manifest ${written.manifestHash} (${String(Object.keys(written.manifest.files).length)} files, ${names}) — unattested until the gate attests it`,
  );
  return {
    result: {
      manifestHash: written.manifestHash,
      file: relative(context.io.cwd, written.manifestFile),
      profiles: Object.keys(written.manifest.profiles),
      files: Object.keys(written.manifest.files).length,
      attested: false,
    },
    created: written.created,
    warnings: written.warnings,
  };
};
