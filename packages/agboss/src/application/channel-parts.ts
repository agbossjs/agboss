import { goneChannelIn } from "../app/answer-target.js";
import type { AppDeps } from "../app/app-deps.js";
import { attachChannelSeam } from "../app/channel-seam.js";
import {
  DEFAULT_EXECUTION_ROLE,
  runsBackground,
  type ExecutionRole,
} from "../app/execution-role.js";
import { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import { attachChannelInbound } from "../metrics/channel-metrics.js";
import type { AssembledApplication } from "./assemble.js";
import { implementationsOf, isInMemory } from "./implementations.js";
import type { InstanceSeams } from "./instance-seams.js";

/**
 * What a channel transport reads and counts on an instance (#1520, #1612): its pauses, whether an answer it records is
 * ever continued, and the meters of its inbound events.
 */

/** What decides whether an answer recorded on the instance is continued by anybody. */
export interface AnswerSources {
  /** The instance's role; absent: every duty. */
  readonly role?: ExecutionRole | undefined;
  /** Whether the pauses are rows of this process that no other instance sees. */
  readonly isAlone: boolean;
  /** An operator's read of the store, or the fork of one isolated child: neither answers a pause. */
  readonly continuesNothing: boolean;
}

/**
 * Why an answer recorded on this instance would never be continued; `undefined` when a worker of the application — this
 * one or another over the same stores — takes it. Read from how the instance is built, not from which workers are alive:
 * a worker that restarts takes the answer when it is back.
 */
export function unansweredWhyOf({
  role,
  isAlone,
  continuesNothing,
}: AnswerSources): string | undefined {
  if (continuesNothing) return "the instance only reads its stores and continues no execution";
  const own = role ?? DEFAULT_EXECUTION_ROLE;
  if (!isAlone || runsBackground(own)) return undefined;
  return `the instance has the role "${own}", which continues no execution, and its pauses are in the memory of this process, where no worker finds them: list a storage the workers share, or run it with ExecutionRole.All`;
}

/** Gives the channel transports of the instance what they read and count. */
export function attachChannels(
  { app, infrastructure }: { readonly app: object; readonly infrastructure: Infrastructure },
  assembled: AssembledApplication,
  parts: {
    readonly role: ExecutionRole | undefined;
    readonly seams: InstanceSeams;
    readonly workflows: readonly { readonly deps: AppDeps }[];
    readonly onInbound: Parameters<typeof attachChannelInbound>[1] | undefined;
  },
): void {
  const { role, seams, workflows, onInbound } = parts;
  const unansweredWhy = unansweredWhyOf({
    role,
    // the instances of one test share the rows in memory, and the CLI's local file stands in for them
    isAlone:
      seams.database === undefined &&
      seams.cliSqlitePath === undefined &&
      isInMemory(implementationsOf(assembled.providers), PausedExecutionRepository),
    continuesNothing: seams.registersBuild === false || seams.isolatedChild !== undefined,
  });
  const { hasTenantContext } = assembled;
  attachChannelSeam(app, () => ({
    pauses: infrastructure.pausedExecutions,
    hasTenantContext,
    unansweredWhy,
    goneChannelOf: (pause, asked) =>
      goneChannelIn(
        workflows.map(({ deps }) => deps),
        pause,
        asked,
      ),
  }));
  if (onInbound !== undefined) attachChannelInbound(app, onInbound);
}
