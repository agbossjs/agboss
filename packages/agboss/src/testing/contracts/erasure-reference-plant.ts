import { expect } from "vitest";
import type { PauseRecord } from "../../infrastructure/pause-record.js";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import { seenOf } from "../../infrastructure/pause-seen.js";
import { recordOf } from "./execution-history-data.js";
import { answerOf } from "./pause-answer-data.js";
import { NINE, pauseOf, RECIPIENTS, TEN } from "./paused-execution-data.js";
import { SUBJECTS, type Canary, type ErasureContractTarget, type Subject } from "./erasure-data.js";
import { actorOf } from "./erasure-plant-records.js";
import { inWorld, type Case } from "./erasure-world.js";

/** What the external reference's cases of the erasure contract plant: pauses sent under a reference, and the logs that copy it. */

export const LISTENING = { ...RECIPIENTS, listeners: ["audit"] };

export const referenceOf = (name: string): Canary => ({
  subject: "actor",
  field: `reference ${name}`,
  text: `canary-reference~${name}~`,
});

export const first = (): Subject => {
  const [subject] = SUBJECTS;
  if (subject === undefined) throw new Error("the contract has no subject");
  return subject;
};

/** What a case works on: the pause store, the first subject, and its tenant's two actors. */
export interface Asked {
  readonly pauses: PausedExecutionRepository;
  readonly subject: Subject;
  readonly x: string;
  readonly y: string;
}

/** The pseudonym an actor's anonymisation gives: what a row of an earlier request names it by. */
export const pseudonymIn = (world: Case, tenantId: string, actorId: string): string => {
  const ring = world.surface().keyring;
  if (ring === undefined) throw new Error("the contract's surface has a key");
  return ring.pseudonymOf(tenantId, actorId);
};

/** Runs `body` where the world has a pause store; elsewhere there is no reference and the case proves nothing. */
export const withPauses = (
  target: ErasureContractTarget,
  body: (world: Case, asked: Asked) => Promise<void>,
): Promise<void> =>
  inWorld(target, async (world) => {
    const { pausedExecutions: pauses } = world.world.stores;
    if (pauses === undefined) {
      expect(pauses).toBeUndefined();
      return;
    }
    const subject = first();
    const { tenantId } = subject;
    await body(world, { pauses, subject, x: actorOf(tenantId, "x"), y: actorOf(tenantId, "y") });
  });

/** An open pause assigned to `assignees` (to nobody in particular when there are none), sent under the reference of `name`. */
export async function sentPause(
  { pauses, subject }: Asked,
  name: string,
  assignees?: readonly string[],
): Promise<PauseRecord> {
  const { tenantId, threadId, rootExecutionId } = subject;
  const base = pauseOf(name, `${rootExecutionId}:clerk-agent:1:${name}`);
  const [opened] = base.trail;
  if (opened === undefined) throw new Error("a pause opens with a trail");
  const assigned = assignees === undefined ? {} : { assignees };
  await pauses.findOrCreateByStepKey({
    ...base,
    ...{ tenantId, threadId, rootExecutionId, executionId: rootExecutionId, ...assigned },
    trail: [{ ...opened, ...assigned }],
  });
  await pauses.markSentByTenantIdAndPauseId(tenantId, name, LISTENING, referenceOf(name).text);
  return foundPause(pauses, tenantId, name);
}

export async function foundPause(
  pauses: PausedExecutionRepository,
  tenantId: string,
  pauseId: string,
): Promise<PauseRecord> {
  const found = await pauses.findByTenantIdAndPauseId(tenantId, pauseId);
  if (found === undefined) throw new Error(`the pause ${pauseId} was not saved`);
  return found;
}

export const answered = (
  pauses: PausedExecutionRepository,
  pause: PauseRecord,
  actorId: string,
): Promise<PauseRecord | undefined> =>
  pauses.resolveByTenantIdAndPauseId(
    pause.tenantId,
    pause.pauseId,
    { decision: { approved: true }, actor: { id: actorId } },
    TEN,
    LISTENING,
    seenOf(pause),
  );

/** Moves the pause in place to `assignees`: a `reassigned` notice that carries the reference is queued. */
export const movedInPlace = (
  pauses: PausedExecutionRepository,
  pause: PauseRecord,
  assignees: readonly string[],
): ReturnType<PausedExecutionRepository["reassignByTenantIdAndPauseId"]> =>
  pauses.reassignByTenantIdAndPauseId(
    pause.tenantId,
    pause.pauseId,
    { seen: seenOf(pause), assignees },
    NINE,
    LISTENING,
  );

const logged = (actorId: string, name: string, stepKey: string) => {
  const answer = answerOf(actorId, true, stepKey);
  const externalRef = referenceOf(name).text;
  return {
    ...answer,
    externalRef,
    trail: answer.trail.map((entry) => ({ ...entry, externalRef })),
  };
};

/** The answer and the history record of an execution whose pause `actorId` answered. */
export async function plantLogs(world: Case, actorId: string, name: string): Promise<void> {
  const { records, executionHistory } = world.world.stores;
  const { tenantId, threadId, rootExecutionId } = first();
  const answer = logged(actorId, name, `${rootExecutionId}:agent:1:${name}`);
  await records?.savePauseAnswer(tenantId, rootExecutionId, answer);
  await executionHistory?.save(
    recordOf(`${rootExecutionId}-${name}`, { tenantId, threadId, pauses: [answer] }),
  );
}
