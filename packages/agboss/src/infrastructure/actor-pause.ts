import type { ActorGuard } from "../core/actors/actor-guard.js";
import { ActorShape, actorIdsOf } from "../core/actors/actor-shapes.js";
import type { PauseRecord } from "./pause-record.js";

/** A pause record as the actor stores keep it (#1471): what the write guard maps, and the ids its index rows name. */

/** `pause` as the rewrites of its tenant say it is kept: an anonymised actor never comes back under its id; the same record when none applies. */
export function guardedPause(guard: ActorGuard, pause: PauseRecord): PauseRecord {
  const kept = guard.value(pause.tenantId, ActorShape.Pause, pause);
  if (kept.answer === undefined) return kept;
  const answer = guard.value(pause.tenantId, ActorShape.PauseAnswer, kept.answer);
  return answer === kept.answer ? kept : { ...kept, answer };
}

/** The actors a pause names: its assignees, its trail, and who answered it. */
export const pauseActorIds = (pause: PauseRecord): string[] => [
  ...actorIdsOf(ActorShape.Pause, pause),
  ...(pause.answer === undefined ? [] : actorIdsOf(ActorShape.PauseAnswer, pause.answer)),
];
