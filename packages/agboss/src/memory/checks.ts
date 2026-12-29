import type { Class } from "../components/injection.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { Ttl } from "../units/index.js";
import { isUncompactedTurns } from "./levels.js";
import {
  KeptHistory,
  WINDOW_ONLY,
  effectiveMemoryMetaOf,
  hasCompactMethod,
  modeOf,
  windowOf,
  type MemoryCompaction,
  type MemoryMeta,
  type MemoryOverrides,
} from "./memory.decorator.js";

/**
 * The assembly checks of a `@Memory` class (#1303): its name ends with `-memory`; `ttl` is a duration
 * or `Ttl.Forever`; `uncompactedTurns` a whole number from 0 or `TurnLimit.All`; `keptHistory` (#1661)
 * is given: `KeptHistory.Unlimited`, or a size and/or a number of turns that holds the window; `turnsBetweenCompactions`,
 * `summaryQueueLength` and `summaryMaxTokens` whole numbers from 1; a summarising model is a chat model; a class has `compaction` or a `compact`
 * method, never both. The decorator's overloads say most of it; these hold for a class the compiler did not check.
 */

const SUFFIX = "-memory";

const isCount = (value: unknown): boolean =>
  typeof value === "number" && Number.isInteger(value) && value >= 1;

const isTtl = (value: unknown): boolean =>
  value === Ttl.Forever || (typeof value === "number" && Number.isFinite(value) && value > 0);

const isPositive = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * The fewest turns a limit must hold: the window readers see in full and, where the memory compacts, the turns that gather
 * until the next compaction — or every compaction would come too late. 1 for a window of every turn: it is what is kept.
 */
function fewestKeptTurns(cls: Class, meta: MemoryMeta): number {
  const window = windowOf(meta);
  if (typeof window !== "number") return 1;
  const gathering = modeOf(cls, meta) === WINDOW_ONLY ? 0 : (meta.turnsBetweenCompactions ?? 1) - 1;
  return Math.max(1, window + gathering);
}

const KEPT_HISTORY_KEYS: ReadonlySet<string> = new Set(["maxSize", "maxTurns"]);

/** What a limit is; a class the compiler did not check may give anything. */
const isLimitObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" &&
  value !== null &&
  Object.keys(value).every((key) => KEPT_HISTORY_KEYS.has(key));

/** `keptHistory` (#1661): required, and one of its forms. */
function keptHistoryViolations(cls: Class, meta: MemoryMeta): RuleViolation[] {
  const given: unknown = meta.keptHistory;
  if (given === KeptHistory.Unlimited) return [];
  if (given === undefined)
    return [
      violation(
        "memory.kept-history-required",
        `${meta.name} sets no keptHistory: say how much of a thread is kept — keptHistory: { maxSize: megabytes(8), maxTurns: 1000 } (either or both, the one reached first applies), or KeptHistory.Unlimited`,
        [cls.name],
      ),
    ];
  const { maxSize, maxTurns } = isLimitObject(given) ? given : {};
  if (maxSize === undefined && maxTurns === undefined)
    return [
      violation(
        "memory.invalid-setting",
        `${meta.name}: keptHistory — { maxSize, maxTurns } with at least one of them and nothing else, or KeptHistory.Unlimited`,
        [cls.name],
      ),
    ];
  return limitViolations(cls, meta, { maxSize, maxTurns });
}

/** The size and the number of turns of a limit, each on its own. */
function limitViolations(
  cls: Class,
  meta: MemoryMeta,
  { maxSize, maxTurns }: { readonly maxSize?: unknown; readonly maxTurns?: unknown },
): RuleViolation[] {
  const bad = badSetting(cls, meta);
  const found: RuleViolation[] = [];
  if (maxSize !== undefined && !isPositive(maxSize))
    found.push(bad("keptHistory.maxSize", maxSize, "a size above 0 (megabytes(8))"));
  const fewest = fewestKeptTurns(cls, meta);
  if (maxTurns !== undefined && !(isCount(maxTurns) && Number(maxTurns) >= fewest))
    found.push(
      bad(
        "keptHistory.maxTurns",
        maxTurns,
        `a whole number from ${String(fewest)} (the window, and the turns that gather until a compaction)`,
      ),
    );
  return found;
}

/** A broken setting of `meta`: `field value — what it must be`. */
const badSetting =
  (cls: Class, meta: MemoryMeta) =>
  (field: string, value: unknown, what: string): RuleViolation =>
    violation("memory.invalid-setting", `${meta.name}: ${field} ${String(value)} — ${what}`, [
      cls.name,
    ]);

/** The settings every memory has: `ttl`, the window and the count between compactions. */
function commonViolations(cls: Class, meta: MemoryMeta): RuleViolation[] {
  const bad = badSetting(cls, meta);
  const found: RuleViolation[] = [];
  if (!isTtl(meta.ttl)) found.push(bad("ttl", meta.ttl, "a duration above 0, or Ttl.Forever"));
  if (meta.uncompactedTurns !== undefined && !isUncompactedTurns(meta.uncompactedTurns))
    found.push(
      violation(
        "memory.uncompacted-turns-invalid",
        `${meta.name}: uncompactedTurns ${JSON.stringify(meta.uncompactedTurns)} — a whole number from 0, or TurnLimit.All`,
        [cls.name],
      ),
    );
  if (meta.turnsBetweenCompactions !== undefined && !isCount(meta.turnsBetweenCompactions))
    found.push(
      bad("turnsBetweenCompactions", meta.turnsBetweenCompactions, "a whole number from 1"),
    );
  return [...found, ...keptHistoryViolations(cls, meta)];
}

/** The settings of a declarative compaction: its limits and a chat model. */
function compactionViolations(cls: Class, meta: MemoryMeta, compaction: MemoryCompaction) {
  const bad = badSetting(cls, meta);
  const found: RuleViolation[] = [];
  if (hasCompactMethod(cls))
    found.push(
      violation(
        "memory.conflicting-compaction",
        `${meta.name}: ${cls.name} sets compaction in its decorator and defines compact(input) — choose one`,
        [cls.name],
      ),
    );
  const { summaryMaxTokens: max, summaryQueueLength: length } = compaction;
  if (max !== undefined && !isCount(max))
    found.push(bad("summaryMaxTokens", max, "a whole number from 1"));
  if (length !== undefined && !isCount(length))
    found.push(bad("summaryQueueLength", length, "a whole number from 1"));
  return found;
}

function settingViolations(cls: Class, meta: MemoryMeta): RuleViolation[] {
  return [
    ...commonViolations(cls, meta),
    ...(meta.compaction === undefined ? [] : compactionViolations(cls, meta, meta.compaction)),
  ];
}

/** Every rule the memory classes break, all at once, their settings as the selected profiles leave them. */
export function memoryViolations(
  classes: readonly Class[],
  overrides?: MemoryOverrides,
): RuleViolation[] {
  return classes.flatMap((cls) => {
    const meta = effectiveMemoryMetaOf(cls, overrides);
    if (meta === undefined) return [];
    const name = meta.name.endsWith(SUFFIX)
      ? []
      : [
          violation("name.kind-suffix", `${meta.name}: a memory's name ends with ${SUFFIX}`, [
            cls.name,
          ]),
        ];
    return [...name, ...settingViolations(cls, meta)];
  });
}
