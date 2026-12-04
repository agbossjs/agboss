import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { frameworkPackageJson } from "../package-json.js";
import { checkpointOf } from "../trust/registry-pin.js";
import { verifyRegistry } from "../trust/registry-verify.js";
import { attestationProblemOf } from "./attestation.js";
import { BuildCode, type BuildProblem } from "./build-error.js";
import { differenceOf, inventoryOf, isSame } from "./inventory.js";
import { profileManifestOf } from "./manifest-profile.js";
import { packageProvenanceProblemsOf } from "./package-provenance.js";
import type { BuildManifest, ProfileManifest } from "./manifest-types.js";
import type { AssembledApplication } from "../application/assemble.js";

/**
 * Every way the running build can differ from its manifest (#1461): the registry and the attestation, the
 * files, the framework version and what the active profile resolves. Names only — files, workflows, slots —
 * never a value of the environment, a prompt or a key.
 */

const MAX_LISTED = 5;

const listed = (names: readonly string[]): string =>
  names.slice(0, MAX_LISTED).join(", ") +
  (names.length > MAX_LISTED ? ` and ${String(names.length - MAX_LISTED)} more` : "");

const problem = (code: BuildCode, message: string): BuildProblem => ({ code, message });

/** The slots whose entries differ (or exist on one side only), sorted. */
const changedSlots = <T>(
  sealed: Readonly<Record<string, T>>,
  live: Readonly<Record<string, T>>,
  same: (left: T, right: T) => boolean,
): string[] =>
  [...new Set([...Object.keys(sealed), ...Object.keys(live)])].sort().filter((name) => {
    const left = sealed[name];
    const right = live[name];
    return left === undefined || right === undefined || !same(left, right);
  });

const promptName = (slot: string): string =>
  slot.slice(slot.lastIndexOf("/") + 1).replace(/^[a-z]+:/, "");

/** What differs between a sealed profile and the one the running application resolves. */
export function profileProblemsOf(
  sealed: ProfileManifest | undefined,
  live: ProfileManifest,
  key: string,
): BuildProblem[] {
  if (sealed === undefined)
    return [problem(BuildCode.ProfileDiffers, `the manifest holds no profile "${key}"`)];
  const prompts = changedSlots(
    sealed.prompts,
    live.prompts,
    (left, right) => left.renderedPromptDigest === right.renderedPromptDigest,
  );
  const models = changedSlots(
    sealed.models,
    live.models,
    (left, right) => left.modelIdentityDigest === right.modelIdentityDigest,
  );
  const workflows = changedSlots(sealed.workflows, live.workflows, (left, right) => left === right);
  return [
    ...prompts.map((slot) =>
      problem(BuildCode.ProfileDiffers, `the prompt of ${promptName(slot)} differs (${slot})`),
    ),
    ...models.map((slot) => problem(BuildCode.ProfileDiffers, `the model of ${slot} differs`)),
    ...(workflows.length === 0
      ? []
      : [
          problem(
            BuildCode.ProfileDiffers,
            `the configuration of workflow ${listed(workflows)} differs`,
          ),
        ]),
    ...(sealed.runtimeConfigHash === live.runtimeConfigHash
      ? []
      : [
          problem(
            BuildCode.ProfileDiffers,
            "the runtime configuration (limits, providers, budgets, storage) differs",
          ),
        ]),
  ];
}

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

/** What start reads of its surroundings, as the checks need it. */
export interface CheckSurroundings {
  /** The program's entry file (`process.argv[1]`): the code that actually runs. */
  readonly entry: string | undefined;
  readonly assembled: AssembledApplication;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

/**
 * `signers.jsonl`: the operator's path (`AGBOSS_SIGNERS_PATH`). Where the root is pinned nothing else is read —
 * a copy inside the attested directory is not the operator's; without a pin (a laptop honouring sealed
 * profiles) the build's own copy, then the working directory's.
 */
function registryPathOf(
  env: NodeJS.ProcessEnv,
  directory: string,
  cwd: string,
): string | undefined {
  const named = env.AGBOSS_SIGNERS_PATH;
  if (isSet(named)) return path.resolve(cwd, named);
  if (isSet(env.AGBOSS_SIGNERS_ROOT)) return undefined;
  return [path.join(directory, "signers.jsonl"), path.join(cwd, "signers.jsonl")].find((one) =>
    existsSync(one),
  );
}

/** The registry's and the attestation's problems: the registry must verify against the pin, then sign the manifest. */
async function attestationProblemsOf(
  manifest: BuildManifest,
  directory: string,
  { env, cwd }: CheckSurroundings,
): Promise<BuildProblem[]> {
  const file = registryPathOf(env, directory, cwd);
  if (file === undefined)
    return [
      problem(
        BuildCode.RegistryMissing,
        "no signers.jsonl: with AGBOSS_SIGNERS_ROOT set, AGBOSS_SIGNERS_PATH names the operator's copy",
      ),
    ];
  const checkpoint = env.AGBOSS_SIGNERS_CHECKPOINT;
  // a pinned root with no checkpoint lets an older registry — from before a revocation — pass
  if (isSet(env.AGBOSS_SIGNERS_ROOT) && !isSet(checkpoint))
    return [
      problem(
        BuildCode.RegistryInvalid,
        "AGBOSS_SIGNERS_ROOT is set without AGBOSS_SIGNERS_CHECKPOINT: a rolled-back registry cannot be told",
      ),
    ];
  // the signature level is the gate's to hold (hardware keys, ADR-0038): start checks the chain and the pin
  const registry = verifyRegistry(
    await readFile(file, "utf8"),
    {
      ...(isSet(env.AGBOSS_SIGNERS_ROOT) ? { genesisHash: env.AGBOSS_SIGNERS_ROOT } : {}),
      // a malformed checkpoint stays malformed: the registry's own check refuses it (#1467), never "absent"
      ...(isSet(checkpoint) ? checkpointOf(checkpoint) : {}),
      requirePin: isSet(env.AGBOSS_SIGNERS_ROOT),
    },
    // Stryker disable next-line StringLiteral: equivalent: only "hardware" asks more of a registry's records than any other level
    "ssh-key",
  );
  const errors = registry.findings.filter((one) => one.severity === "error");
  if (errors.length > 0)
    return [
      problem(
        BuildCode.RegistryInvalid,
        `signers.jsonl does not verify (${listed(errors.map((one) => one.message))})`,
      ),
    ];
  const unattested = attestationProblemOf(manifest, registry);
  return unattested === undefined ? [] : [unattested];
}

/** The files and the framework's version against the manifest. */
async function artifactProblemsOf(
  manifest: BuildManifest,
  directory: string,
): Promise<BuildProblem[]> {
  const difference = differenceOf(manifest.files, await inventoryOf(directory));
  const found: BuildProblem[] = [];
  if (!isSame(difference)) {
    const parts = [
      ["modified", difference.modified],
      ["missing", difference.missing],
      ["unexpected", difference.unexpected],
    ] as const;
    found.push(
      problem(
        BuildCode.FilesDiffer,
        parts
          .filter(([, names]) => names.length > 0)
          .map(([what, names]) => `${what} ${listed(names)}`)
          .join("; "),
      ),
    );
  }
  const core = (frameworkPackageJson() as { version?: string }).version;
  if (core !== undefined && manifest.coreVersion !== core)
    found.push(
      problem(
        BuildCode.CoreVersion,
        `@agboss/core is ${core}, the build was attested with ${manifest.coreVersion}`,
      ),
    );
  return [...found, ...packageProvenanceProblemsOf(manifest, directory, core)];
}

/**
 * The code that runs must be the code the manifest vouches for: the entry file, by its real path, lies inside
 * the inventoried directory and is one of the manifest's files. A valid manifest beside another program
 * attests nothing.
 */
async function entryProblemsOf(
  manifest: BuildManifest,
  directory: string,
  { entry, cwd }: CheckSurroundings,
): Promise<BuildProblem[]> {
  const refuse = (why: string): BuildProblem[] => [problem(BuildCode.EntryNotInBuild, why)];
  if (entry === undefined) return refuse("the program's entry file is unknown");
  let real: string;
  let root: string;
  try {
    real = await realpath(path.resolve(cwd, entry));
    root = await realpath(directory);
  } catch {
    return refuse("the program's entry file cannot be resolved");
  }
  const relative = path.relative(root, real).split(path.sep).join("/");
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative))
    return refuse("the program's entry file is outside the attested build's directory");
  return Object.hasOwn(manifest.files, relative)
    ? []
    : refuse(`the program's entry file ${relative} is not one of the build's files`);
}

/** Every reason the running build is not the attested one; none when it is. */
export async function problemsOf(
  manifest: BuildManifest,
  directory: string,
  surroundings: CheckSurroundings,
  key: string,
): Promise<BuildProblem[]> {
  return [
    ...(await attestationProblemsOf(manifest, directory, surroundings)),
    ...(await artifactProblemsOf(manifest, directory)),
    ...(await entryProblemsOf(manifest, directory, surroundings)),
    ...profileProblemsOf(manifest.profiles[key], profileManifestOf(surroundings.assembled), key),
  ];
}
