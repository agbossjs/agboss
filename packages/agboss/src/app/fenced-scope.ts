import { noteOwnEffect } from "../flow/context/effect-makers.js";
import { currentFrame } from "../flow/context/frame.js";
import { inEffectScope } from "./effect-guard.js";

/** `work` as the callback of `Idempotency.fenced`: its step's own write (#1621). */
export function inFenced<T>(name: string, work: () => T): T {
  noteOwnEffect(currentFrame(), name);
  return inEffectScope("fenced", name, work);
}
