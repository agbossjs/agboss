import type { BuiltApp } from "../app/create-app.js";
import type { ExecutionRole } from "../app/execution-role.js";
import type { OwnBuild } from "../app/own-build.js";
import { assignmentOf } from "../app/tree-assignment.js";
import { shownValueOf } from "../core/shown-value.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { LiveBuild } from "../turns/index.js";

/** A canary instance (#1665, ADR-0048): a new build beside the primary one, which runs only what an experiment pins to it. */

/** The variable that makes an instance a canary where `createApp` was given no `canary`. */
export const CANARY_VARIABLE = "AGBOSS_CANARY";

/**
 * Whether the instance is a canary: `createApp`'s `canary`, else `AGBOSS_CANARY`. A variable that is neither `true` nor
 * `false` is refused: read as "no", a mistyped canary would claim the primary traffic.
 */
export function isCanaryOf(options: {
  readonly canary?: boolean | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
}): boolean {
  if (options.canary !== undefined) return options.canary;
  const value = (options.processEnv ?? process.env)[CANARY_VARIABLE];
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new TypeError(`${CANARY_VARIABLE} is "true" or "false" — not ${shownValueOf(value)}`);
}

/** Which duties an instance's options give it: its role (#1614) and whether it is a canary. */
export const dutiesOf = (
  options: Parameters<typeof isCanaryOf>[0] & { readonly role?: ExecutionRole | undefined },
): { readonly role: ExecutionRole | undefined; readonly isCanary: boolean } => ({
  role: options.role,
  isCanary: isCanaryOf(options),
});

/** Whether a primary worker of a live build is alive: only it takes what is pinned to no build. */
export const hasPrimary = ({ instances, canaryInstances }: LiveBuild): boolean =>
  instances > canaryInstances;

/** What a variant's executions need: its profile, and its build when they are pinned to one. */
export interface VariantNeeds {
  readonly profile: string;
  readonly buildId?: string | undefined;
}

/** How many of a build's workers are not known to be unable to run what `needs` says: its primaries, or all of them for what is pinned to it. */
function runnersOf(live: LiveBuild, { profile, buildId }: VariantNeeds): number {
  if (buildId !== undefined && buildId !== live.buildId) return 0;
  const without = live.unavailableProfiles?.find((one) => one.profile === profile);
  const all = live.instances - (without?.instances ?? 0);
  if (buildId !== undefined) return all;
  return all - live.canaryInstances + (without?.canaryInstances ?? 0);
}

/**
 * Whether some worker alive may run a variant's profile (#1665, ADR-0048). That none can needs proof: every one of them tried and said
 * so with its beat. One that never tried, or is only busy, may; so may anybody for an instance that registered no build and sees none.
 */
export async function mayRun(own: OwnBuild | undefined, needs: VariantNeeds): Promise<boolean> {
  if (own?.ref === undefined) return true;
  const live = await own.records.liveBuilds(own.application, own.aliveSince());
  return live.some((one) => runnersOf(one, needs) > 0);
}

/** The background moves of a tree an instance makes on its own: its recovery, the end and the wakes of what an instance died in, its pauses' looks. */
type OwnMoves = Pick<
  BuiltApp,
  "recover" | "expire" | "resend" | "poll" | "closeOrphan" | "wakeAnswered" | "wakeParked"
>;

/**
 * The workflows of a canary as its sweep and its timers move them: only a tree whose last build (`latest`) is the instance's own, or
 * one no build took yet that is pinned to it (its worker died as it began): it is stamped here, as its worker would have, so the rules
 * of ADR-0043 know whose it is. Every other tree is left to the primary workers.
 */
export function ownTreesOnly(
  workflows: readonly BuiltApp[],
  parts: {
    readonly ownBuild?: Pick<OwnBuild, "ref" | "records" | "stamp"> | undefined;
    readonly infrastructure: Pick<Infrastructure, "executionTrees" | "rootQueue">;
  },
): readonly BuiltApp[] {
  const { ownBuild, infrastructure } = parts;
  const isOwn = async (tenantId: string, rootExecutionId: string | null): Promise<boolean> => {
    const self = ownBuild?.ref?.buildId;
    if (ownBuild === undefined || self === undefined || rootExecutionId === null) return false;
    const taken = await ownBuild.records.executionBuild(tenantId, rootExecutionId);
    if (taken !== undefined) return taken.latest.buildId === self;
    const { executionTrees, rootQueue } = infrastructure;
    const pin = await assignmentOf(executionTrees, rootQueue, { tenantId, rootExecutionId });
    return (
      pin?.targetBuildId === self && (await ownBuild.stamp(tenantId, rootExecutionId)).isStamped
    );
  };
  return workflows.map((one) => {
    const moves: OwnMoves = {
      recover: async (record, signal) => {
        if (await isOwn(record.tenantId, record.runId)) await one.recover(record, signal);
      },
      expire: async (record, ...rest) => {
        if (await isOwn(record.tenantId, record.runId)) await one.expire(record, ...rest);
      },
      resend: async (pause, ...rest) => {
        if (await isOwn(pause.tenantId, pause.rootExecutionId)) await one.resend(pause, ...rest);
      },
      // a pause that is not its own is refused by nobody: a primary instance polls it
      poll: async (pause, ...rest) =>
        (await isOwn(pause.tenantId, pause.rootExecutionId)) ? one.poll(pause, ...rest) : undefined,
      closeOrphan: async (record) =>
        (await isOwn(record.tenantId, record.runId)) && one.closeOrphan(record),
      wakeAnswered: async (record) =>
        (await isOwn(record.tenantId, record.runId)) && one.wakeAnswered(record),
      wakeParked: async (record) =>
        (await isOwn(record.tenantId, record.runId)) && one.wakeParked(record),
    };
    return { ...one, ...moves };
  });
}
