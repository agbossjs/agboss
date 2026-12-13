import { z } from "zod";

/**
 * The lines of `gates.yaml` that #726 adds (the eval engineering discipline after 0.1.2): the `model-switch` gate's own
 * lines, where its period spend is kept (`spendStore`), the limit per period (`maxSpendPerPeriod`) and who is told of a
 * failed gate (`notify`). `gates-policy.ts` composes them into the policy; they live apart so that file stays the form.
 * Unknown keys fail closed as everywhere in the policy.
 */

/** `2 USD`: a limit in spend (the policy's own grammar). */
const spend = z.string().regex(/^\d+(\.\d+)? USD$/u);

/** A share from 0 to 1. */
const share = z.number().min(0).max(1);

/**
 * `maxSpendPerPeriod` (#726, decision 20): what every eval of the gate (or, at `eval.maxSpendPerPeriod`, of the project)
 * may spend in a window — a calendar day, week or month in UTC, or a rolling duration (`7d`, `48h`). A spend limit, a
 * token limit or both; a window with neither limits nothing and is refused.
 */
export const periodLines = z
  .strictObject({
    maxSpend: spend.optional(),
    maxTokens: z.number().int().positive().optional(),
    window: z.union([
      z.enum(["calendar-day", "calendar-week", "calendar-month"]),
      z.string().regex(/^[1-9]\d*(h|d)$/u),
    ]),
  })
  .refine((lines) => lines.maxSpend !== undefined || lines.maxTokens !== undefined, {
    error: "a period limit names maxSpend, maxTokens or both",
  });

/** A folder of the project under `.agboss/` (never tracked, never in the policy's signed surface): no `.` or `..` segment. */
const localPrefix = z
  .string()
  .regex(
    /^\.agboss(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+)+$/u,
    "a folder under .agboss/ (the policy never signs it, git never tracks it)",
  );

/**
 * `spendStore` (#726): where the period spend is kept — one immutable record per gate run, so parallel runs and a re-run
 * of a failed CI job never overwrite each other. `local-disk` keeps it in a folder of the project under `.agboss/`
 * (default `.agboss/eval-spend`: a persistent runner); `s3` in a bucket every runner shares, its credentials the
 * process's own `AWS_*` variables — never a secret in this file.
 */
export const spendStoreLines = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local-disk"), prefix: localPrefix.optional() }),
  z.strictObject({
    kind: z.literal("s3"),
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u, "an S3 bucket name"),
    region: z.string().min(1).optional(),
    endpoint: z.url().optional(),
    prefix: z
      .string()
      .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u, "a key prefix")
      .optional(),
  }),
]);

/** `notify` (#726): the channel a failed gate is told on; `gate-and-suite` keeps one open GitHub issue per gate and suite. */
export const notifyLines = z.strictObject({
  channel: z.enum(["github", "slack", "telegram"]),
  dedupeBy: z.enum(["gate-and-suite", "none"]).optional(),
});

/**
 * The `model-switch` gate's verdict over an `agboss eval shadow-replay` report of the candidate (#726, #1477): the share
 * of replays that failed anew, left the frozen world or changed route that it accepts, the least replays it reads from,
 * and how far a judge's pass rate may drop between the kept outputs and the candidate's (`shadow-replay --judges`).
 */
export const shadowLines = z
  .strictObject({
    maxNewErrorRate: share.optional(),
    maxDivergedBoundaryRate: share.optional(),
    maxRouteChangedRate: share.optional(),
    maxJudgePassRateDrop: share.optional(),
    minReplayed: z.number().int().min(1).optional(),
  })
  .refine((lines) => Object.keys(lines).some((key) => key !== "minReplayed"), {
    error: "a shadow verdict names at least one limit",
  });
