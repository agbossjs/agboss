import { z } from "zod";
import { KeptHistory } from "../memory/memory.decorator.js";
import { Ttl } from "../units/index.js";
import { UncompactedTurnsSchema } from "./types.js";

/** How long something is kept: milliseconds above 0, or `Ttl.Forever` (`"forever"`). */
export const keptFor = z.union([z.number().positive(), z.literal(Ttl.Forever)]);

/** How much of a thread is kept (#1661): a size in bytes and/or a number of turns, or `KeptHistory.Unlimited` (`"unlimited"`). */
const keptHistory = z.union([
  z
    .strictObject({
      maxSize: z.number().positive().optional(),
      maxTurns: z.number().int().positive().optional(),
    })
    .refine((one) => one.maxSize !== undefined || one.maxTurns !== undefined, {
      error: "give maxSize and/or maxTurns",
    }),
  z.literal(KeptHistory.Unlimited),
]);

/** What a profile changes of one `@Memory`, by its name: its keep time, its window, its compaction pace and its limit. */
export const MemoryOverlaySchema = z
  .strictObject({
    ttl: keptFor.optional(),
    uncompactedTurns: UncompactedTurnsSchema.optional(),
    turnsBetweenCompactions: z.number().int().positive().optional(),
    keptHistory: keptHistory.optional(),
  })
  .refine((one) => Object.keys(one).length > 0, {
    error: "give ttl, uncompactedTurns, turnsBetweenCompactions and/or keptHistory",
  });
