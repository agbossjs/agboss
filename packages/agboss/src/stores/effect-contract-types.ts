/** What a fenced-effect and an outbound-call store keep of an effect's undo (#1621): who made it, who relies on it, its mark. */
export {
  replayWriterOf,
  type ReplayWriter,
  type StoredEffectFacts,
} from "../infrastructure/fenced-effect-writer.js";
export * from "../infrastructure/effect-undo.js";
// also in the root entry
export type {
  KeyedEffect,
  KeyedEffectKind,
  OutboundCallReliance,
  SkippedUndo,
  StepEffects,
} from "../index.js";
