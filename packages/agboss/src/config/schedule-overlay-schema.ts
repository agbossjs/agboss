import { z } from "zod";
import {
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../schedules/schedule-policies.js";

/** What a profile changes of one `@Schedule`, by its name; the bounds of each value are the assembly's rules. */
export const ScheduleOverlaySchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    cron: z.string().min(1).optional(),
    every: z.number().positive().optional(),
    timeZone: z.string().min(1).optional(),
    whenNonWorking: z.enum(ScheduleCalendarPolicy).optional(),
    calendarSearchWindow: z.number().positive().optional(),
    maxCalendarProbes: z.number().int().positive().optional(),
    overlapPolicy: z.enum(ScheduleOverlapPolicy).optional(),
    misfirePolicy: z.enum(ScheduleMisfirePolicy).optional(),
    misfireGrace: z.number().positive().optional(),
    timeout: z.number().positive().optional(),
  })
  .refine((one) => Object.keys(one).length > 0, { error: "give at least one setting" })
  .refine((one) => one.cron === undefined || one.every === undefined, {
    error: "give cron or every, not both",
  });
