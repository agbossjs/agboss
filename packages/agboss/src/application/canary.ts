import type { BuiltApp } from "../app/create-app.js";
import type { ExecutionRole } from "../app/execution-role.js";
import type { OwnBuild } from "../app/own-build.js";
import { shownValueOf } from "../core/shown-value.js";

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

/** The background moves of a tree an instance makes on its own: its recovery, the end and the wakes of what an instance died in, its pauses' looks. */
type OwnMoves = Pick<
  BuiltApp,
  "recover" | "expire" | "resend" | "poll" | "closeOrphan" | "wakeAnswered" | "wakeParked"
>;

/**
 * The workflows of a canary as its sweep and its timers move them: only a tree whose last build (`latest`) is the instance's own —
 * the primary build's trees, and the ones no build is known of, are left to the primary workers.
 */
export function ownTreesOnly(
  workflows: readonly BuiltApp[],
  ownBuild: Pick<OwnBuild, "ref" | "records"> | undefined,
): readonly BuiltApp[] {
  const isOwn = async (tenantId: string, rootExecutionId: string | null): Promise<boolean> => {
    const self = ownBuild?.ref?.buildId;
    if (ownBuild === undefined || self === undefined || rootExecutionId === null) return false;
    const taken = await ownBuild.records.executionBuild(tenantId, rootExecutionId);
    return taken?.latest.buildId === self;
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
      poll: async (pause, ...rest) => {
        if (await isOwn(pause.tenantId, pause.rootExecutionId)) await one.poll(pause, ...rest);
      },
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
