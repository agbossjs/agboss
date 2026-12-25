import { z } from "zod";
import type { SkippedUndo, StepEffects } from "../flow/compensation.js";
import { KeyedEffectKind } from "../flow/context/keyed-effects.js";

/** What a stored step or undo says of whose its effects are (#1621), as the stores read it back. */

const text = z.string();
const count = z.number().int().nonnegative();

const StoredForeignEffect = z.object({ name: text, executionId: text.optional() });

const StoredVisit = z.object({ nodeId: text, visitNumber: count, itemIndex: count.optional() });

const StoredOtherStep = z.object({
  name: text,
  undo: text.optional(),
  step: text.optional(),
  visitNumber: count.optional(),
  itemIndex: count.optional(),
});

/** The fields of `MixedEffects`. */
export const mixedEffectsShape = {
  own: z.array(text),
  others: z.array(StoredForeignEffect),
  otherSteps: z.array(StoredOtherStep).optional(),
  reliedOn: z
    .array(
      z.object({
        name: text,
        executionIds: z.array(text),
        unlisted: count.optional(),
        visits: z.array(StoredVisit).optional(),
        unlistedVisits: count.optional(),
      }),
    )
    .optional(),
  expired: z.array(text).optional(),
  pending: z.array(text).optional(),
};

export const StoredMixedEffects = z.object(mixedEffectsShape);

export const StoredSkippedUndo: z.ZodType<SkippedUndo> = z.object({
  otherSteps: z.array(StoredOtherStep),
  others: z.array(StoredForeignEffect),
});

export const StoredStepEffects: z.ZodType<StepEffects> = z.object({
  keyed: z.array(
    z.object({
      kind: z.enum(KeyedEffectKind),
      name: text,
      businessKey: text,
      previousBusinessKey: text.optional(),
      businessKeyHash: text.optional(),
      maker: text.optional(),
      madeBy: StoredVisit.optional(),
      keptBy: StoredOtherStep.optional(),
      expiresAt: text.nullable(),
      isDeclined: z.literal(true).optional(),
    }),
  ),
  besides: z.array(text),
});
