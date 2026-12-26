import { lazyLoad } from "../infrastructure/clock.js";
import type { ProfileSelection } from "../config/profile-names.js";
import { isDeepStrictEqual } from "node:util";
import type { BuildOptions } from "../app/app-deps.js";
import { ExecutionRole } from "../app/execution-role.js";
import { LentBuild } from "../app/lent-build.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { resolvedStorageOf } from "../storage/storage-assembly.js";
import type { AssembledApplication } from "./assemble.js";
import type { BuiltApplication } from "./create-app.js";
import { implementationsOf } from "./implementations.js";
import { reusedOf, type InstanceBase } from "./instance-base.js";
import { checkCertificates } from "./instance-certificates.js";
import type { InstanceSeams } from "./instance-seams.js";
import type { PauseNoticeHub } from "./pause-notice-hub.js";

/**
 * The workflow set of a candidate profile (#1665, ADR-0048): the application assembled with the profile layered over the
 * instance's own, and its workflows started beside the instance's. Their components, models and MCP servers are the set's; the
 * stores, the log, the observers, the build and the step slots stay the instance's, and it claims and sweeps nothing itself.
 */

/** What the instance the sets run in was built from. */
export interface CandidateHost {
  readonly assembled: AssembledApplication;
  readonly options: BuildOptions;
  readonly seams: InstanceSeams;
  readonly base: InstanceBase;
}

/** Builds an assembled application (`buildApplication`): given, so that this module does not import what loads it. */
export type BuildApplication = (
  assembled: AssembledApplication,
  options: BuildOptions,
  seams: InstanceSeams,
) => Promise<BuiltApplication>;

/** Which stores an application keeps its rows in: its storage's settings and the class of each contract. */
const storesOf = (assembled: AssembledApplication, processEnv: NodeJS.ProcessEnv) => ({
  storage: resolvedStorageOf(assembled.storage, processEnv),
  classes: implementationsOf(assembled.providers).map((choice) => choice.implementation),
});

/** The application under `profile`, refused when the profile moves it to other stores: a set runs on the instance's. */
export async function candidateOf(
  { assembled, options, seams }: Pick<CandidateHost, "assembled" | "options" | "seams">,
  profile: ProfileSelection,
): Promise<AssembledApplication> {
  const candidate = await assembled.withCandidateProfile?.(profile);
  if (candidate === undefined)
    throw new ConfigError.Option({ message: `${assembled.name} cannot be assembled again` });
  const processEnv = options.processEnv ?? process.env;
  if (!isDeepStrictEqual(storesOf(candidate, processEnv), storesOf(assembled, processEnv)))
    throw new ConfigError.Option({
      message: `it changes the storage or a store of ${assembled.name}: a variant runs on the stores of the instance`,
    });
  // a profile may give the live judge (#1664) another model than its certificate is for
  if (seams.checksCertificates === true) await checkCertificates(candidate, options);
  // a test that builds some of the workflows (`only`) runs the same ones under a profile
  const kept = new Set(assembled.workflows.map((one) => one.config.name));
  return {
    ...candidate,
    workflows: candidate.workflows.filter((one) => kept.has(one.config.name)),
  };
}

/** The instance's pause notices as a set uses them: it is told of nothing the instance is stopped or bound by. */
const lentNotices = (hub: PauseNoticeHub): PauseNoticeHub => ({
  noticesFor: (depsOf) => hub.noticesFor(depsOf),
  recipientsOf: (pause) => hub.recipientsOf(pause),
  recipients: () => hub.recipients(),
  delivered: () => {
    hub.delivered();
  },
  look: () => hub.look(),
  settled: () => hub.settled(),
  tallyTo: () => undefined,
  bind: () => undefined,
  interruptedBy: () => undefined,
});

/** The instance's base as the set of a candidate profile runs on it; its stop waits for its own steps, not the instance's. */
async function lentBaseOf(host: CandidateHost, candidate: AssembledApplication) {
  const { base } = host;
  const { pii, own, observed, instance } = base;
  const { instancePartsOf } = await lazyLoad(import("./instance-steps.js"));
  const contexts = { application: { instanceId: instance.remoteChildren.instanceId } };
  const { clock } = pii.infrastructure;
  const stores = { ...pii.infrastructure, outages: base.bounds?.outages };
  const fresh = await instancePartsOf(candidate, clock, pii.log, stores, contexts);
  return {
    ...base,
    // the instance's mask has these policies already: a profile lists none of its own
    pii: { ...pii, mask: { ...pii.mask, withWorkflow: () => undefined } },
    instance: {
      ...fresh,
      stepSlots: instance.stepSlots,
      notices: lentNotices(instance.notices),
    },
    observed,
    own: {
      ...own,
      ownBuild: own.ownBuild === undefined ? undefined : new LentBuild(own.ownBuild),
    },
  } satisfies InstanceBase;
}

/** The started workflow set of `profile` in the instance `host`. */
export async function candidateApplicationOf(
  host: CandidateHost,
  profile: ProfileSelection,
  build: BuildApplication,
): Promise<BuiltApplication> {
  const candidate = await candidateOf(host, profile);
  const { options, seams, base } = host;
  return build(
    candidate,
    // `Api`: its executions run in this process, and it has no sweep, claim or timer of its own
    { ...options, role: ExecutionRole.Api, canary: false },
    {
      ...seams,
      clock: base.pii.infrastructure.clock,
      instanceId: base.instance.remoteChildren.instanceId,
      reused: reusedOf(base),
      quiet: seams.quiet,
      host: await lentBaseOf(host, candidate),
    },
  );
}
