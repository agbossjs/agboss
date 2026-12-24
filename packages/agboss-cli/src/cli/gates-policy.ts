import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { CliError } from "./errors.js";
import { percentileLines } from "./gates-percentile-policy.js";
import { notifyLines, periodLines, shadowLines, spendStoreLines } from "./gates-policy-lines.js";

/**
 * The project gate's policy (#1464, #726): `gates.yaml` at the project's root — one file of gates by
 * trigger, plus the project-wide lines every gate shares. It is the form later waves fill: a check
 * the gate learns reads its line here (`tests`, `eval`, `models`, `supplyChain`, …) and a line no
 * wave reads yet is still parsed, so the file written today stays valid. Unknown keys fail closed
 * (`gates.invalid`): a misspelt line is never a line that quietly does nothing.
 */

/** The file the policy lives in, at the project's root. */
export const GATES_FILE = "gates.yaml";

/** The triggers a gate can be asked for, in the order a change meets them. */
export const TRIGGERS = [
  "pull-request",
  "protected",
  "release",
  "schedule",
  "model-switch",
] as const;
export type Trigger = (typeof TRIGGERS)[number];

/** `24h`, `7d`, `30m`, `0` — a limit in time; `0` is "always live". */
const duration = z.union([z.literal(0), z.string().regex(/^\d+(ms|s|m|h|d)$/u)]);

/** `2 USD` — a limit in spend, always beside a limit in tokens. */
const spend = z.string().regex(/^\d+(\.\d+)? USD$/u);

/** What an eval run may cost and how it runs (#862, #863, #867, #1468). */
const evalLines = z.strictObject({
  mode: z.enum(["fast-gate", "stability"]).optional(),
  suites: z.union([z.literal("affected"), z.array(z.string())]).optional(),
  maxSpend: spend.optional(),
  maxTokens: z.number().int().positive().optional(),
  holdout: z.boolean().optional(),
  holdoutMaxAge: duration.optional(),
  judgeGateTtl: duration.optional(),
  replayCacheTtl: duration.optional(),
  replayCache: z.boolean().optional(),
  every: duration.optional(),
  // executed runs, both sides, a regression needs before it may be read as a suspected provider drift (#866): a whole number from 5
  driftMinSamples: z.number().int().min(5).optional(),
  // the gate fails while a node of the application is not verified by an approved case that ran it live (#867)
  noBlindNodes: z.boolean().optional(),
  // opt-in ratchets of the suite's p95 latency and spend against its baseline (#1550): never production history
  ...percentileLines,
});

/** One gate: what must hold when the project is asked for this trigger. */
const gate = z.strictObject({
  tests: z.literal("required").optional(),
  eval: evalLines.optional(),
  attest: z.array(z.string()).optional(),
  // #726: the period limit of this gate's evals and who is told when it fails
  maxSpendPerPeriod: periodLines.optional(),
  notify: notifyLines.optional(),
});

/** The `model-switch` gate (#726): the matrix of two profiles and the verdict over a shadow-replay report of the candidate. */
const modelSwitchGate = gate
  .extend({
    eval: evalLines.extend({ maxCostIncreasePct: z.number().min(0).optional() }).optional(),
    shadow: shadowLines.optional(),
  })
  .refine((lines) => lines.eval !== undefined || lines.shadow !== undefined, {
    error:
      "a model-switch gate names eval, shadow or both: a gate that compares nothing is no gate",
  });

const warnings = z.strictObject({ warnings: z.enum(["warn", "error"]).optional() });

/** A text that says something: blanks are none. */
const words = z.string().trim().min(1);

/** A signed exception to a rule of the gate, with the reason it was granted. */
const exemptions = (key: string) => z.array(z.strictObject({ [key]: words, reason: words }));

const policy = z.strictObject({
  language: warnings.optional(),
  // `against`: the snapshots (files, or folders of `agboss describe --json` output) `gate run` compares
  // the source with, the project's own earlier one among them (`[federation.version-not-bumped]`)
  compatibility: z
    .strictObject({
      warnings: warnings.shape.warnings,
      against: z.array(z.string().min(1)).min(1).optional(),
    })
    .optional(),
  tests: z
    .strictObject({ required: z.boolean().optional(), command: z.string().min(1).optional() })
    .optional(),
  build: z
    .strictObject({ command: z.string().min(1), outputDirectory: z.string().min(1) })
    .optional(),
  // the project-wide lines of the eval: the token limit a gate without its own stops at (#1464), the judge gate's and the replay cache's time to live, the blind-node gate, and the
  // holdout's query budget a UTC month (a whole number from 1, default 10; a suite may set its own) and its gap threshold
  // (0 to 1, default 0.10; #1468)
  eval: evalLines
    .pick({ judgeGateTtl: true, replayCacheTtl: true, noBlindNodes: true, maxTokens: true })
    .extend({
      maxSpendPerPeriod: periodLines.optional(),
      holdoutBudget: z.number().int().min(1).optional(),
      holdoutMaxGap: z.number().min(0).max(1).optional(),
    })
    .optional(),
  spendStore: spendStoreLines.optional(),
  cassettes: z.strictObject({ maxAge: duration.optional() }).optional(),
  skills: z.enum(["warn", "error", "off"]).optional(),
  // the files of the project outside its code and tests that the project-policy signature covers (#1466, ADR-0038):
  // `exclude` takes a path pattern out, `include` forces one in (a `tests/setup.ts` a runner loads); changing either needs the signature
  policy: z
    .strictObject({
      exclude: z.array(z.string().min(1)).optional(),
      include: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  signing: z.strictObject({ mode: z.enum(["hardware", "ssh-key", "none"]) }).optional(),
  models: z.strictObject({ allowUnpinnedAliases: exemptions("model").optional() }).optional(),
  // an @agboss/* package the gate cannot verify (an air-gapped mirror that strips Sigstore bundles, #1485): named, with
  // the reason, until `expiresAt` when given; the file is signed with the rest of the policy (#1466)
  supplyChain: z
    .strictObject({
      allowUnverifiedPackages: z
        .array(
          z.strictObject({
            packageName: z.string().regex(/^@agboss\/[a-z0-9][a-z0-9._-]*$/u),
            reason: words,
            expiresAt: z
              .string()
              .refine((at) => Number.isFinite(Date.parse(at)), "a date and time")
              .optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  gates: z
    .strictObject({
      "pull-request": gate.optional(),
      protected: gate.optional(),
      release: gate.optional(),
      schedule: gate.optional(),
      "model-switch": modelSwitchGate.optional(),
    })
    .superRefine((gates, context) => {
      // the hidden cases are read only by a dedicated gate of a protected ref (#1468, decisions 127, 137): a pull request or the
      // per-merge `protected` gate never runs the holdout, so its monthly budget can never deadlock a merge
      for (const trigger of ["pull-request", "protected", "model-switch"] as const)
        if (gates[trigger]?.eval?.holdout === true)
          context.addIssue({
            // Stryker disable next-line StringLiteral: equivalent: nothing reads the code of a custom issue, only its path and message
            code: "custom",
            path: [trigger, "eval", "holdout"],
            message: "the holdout runs only on the release and schedule gates",
          });
      // the age of the newest hidden run is checked on the `protected` gate alone: a pull request never reads the hidden set
      for (const trigger of ["pull-request", "model-switch"] as const)
        if (gates[trigger]?.eval?.holdoutMaxAge !== undefined)
          context.addIssue({
            // Stryker disable next-line StringLiteral: equivalent: nothing reads the code of a custom issue, only its path and message
            code: "custom",
            path: [trigger, "eval", "holdoutMaxAge"],
            message: "the hidden run's age is checked only on the protected gate",
          });
    })
    .optional(),
});

/** The policy of a project, as read. */
export type GatesPolicy = z.infer<typeof policy>;
export type TriggerGate = z.infer<typeof gate>;

const invalid = (message: string): CliError => new CliError("gate", "gates.invalid", message);

/** `gates.pull-request.eval.maxSpend`: where in the file an issue is; never the value. */
const pathOf = (path: readonly PropertyKey[]): string =>
  path.length === 0 ? "the file" : path.map(String).join(".");

/** The policy the project's root holds; undefined when it has no `gates.yaml` (ungated). */
export function readGatesPolicy(root: string): GatesPolicy | undefined {
  const file = join(root, GATES_FILE);
  if (!existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(file, "utf8"));
  } catch {
    throw invalid(`${GATES_FILE} is not valid YAML`);
  }
  // an empty file is an empty policy; anything but a map is not a policy
  const checked = policy.safeParse(parsed ?? {});
  if (checked.success) return checked.data;
  const issues = checked.error.issues.map((issue) =>
    issue.code === "unrecognized_keys"
      ? `${pathOf(issue.path)}: unknown ${issue.keys.length === 1 ? "line" : "lines"} ${issue.keys.join(", ")}`
      : `${pathOf(issue.path)}: ${issue.message}`,
  );
  throw invalid(`${GATES_FILE} is not a gate policy — ${issues.join("; ")}`);
}

/** Whether `given` names a trigger. */
export const isTrigger = (given: string): given is Trigger =>
  (TRIGGERS as readonly string[]).includes(given);
