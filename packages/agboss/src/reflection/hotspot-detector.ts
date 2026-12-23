import { ConfigError } from "../core/error-families/config-errors.js";
import { shownLimit } from "../graph/count-limit.js";
import { ADVICE } from "./hotspot-advice.js";
import {
  HOTSPOT_THRESHOLDS,
  NODE_RULES,
  type HotspotFinding,
  type HotspotKind,
  type HotspotSeverity,
  type HotspotThresholds,
} from "./hotspot-rules.js";
import type { WorkflowSummary } from "./summary.js";

export {
  HOTSPOT_THRESHOLDS,
  type HotspotKind,
  type HotspotSeverity,
  type HotspotThresholds,
} from "./hotspot-rules.js";

/** The hotspots of a summary (#1664): the same numbers give the same list in the same order, at no model cost. */

/** A place in a workflow the numbers point at, with what to discuss and how to check it. */
export interface ReflectionHotspot {
  /** The same for the same workflow, kind and node. */
  readonly id: string;
  readonly kind: HotspotKind;
  readonly severity: HotspotSeverity;
  readonly workflow: string;
  readonly node?: string | undefined;
  readonly buildId?: string | undefined;
  /** People disagreed with this workflow's judge: recalibrate it before anything is changed against its verdicts. */
  readonly judgeFirstBlocked: boolean;
  readonly metrics: Readonly<Record<string, number>>;
  /** Levers to weigh with a person, never an edit to apply. */
  readonly discussionPrompts: readonly string[];
  readonly verificationCommands: readonly string[];
  readonly sampleExecutionIds: readonly string[];
}

/** A name inside an id, its `:` escaped: two names never give one id. */
const idPart = (name: string): string => name.replaceAll("%", "%25").replaceAll(":", "%3A");

interface Ranked {
  readonly hotspot: ReflectionHotspot;
  readonly rank: readonly [severity: number, kind: number, impact: number];
}

const SEVERITIES: readonly HotspotSeverity[] = ["critical", "high", "medium"];
const KINDS: readonly HotspotKind[] = ["judge-human-drift", ...NODE_RULES.map(([kind]) => kind)];

/** The defaults with the given ones over them, each a finite number that is not negative. */
function limitsOf(given: Partial<HotspotThresholds>): HotspotThresholds {
  const limits: Record<string, number> = { ...HOTSPOT_THRESHOLDS };
  for (const [name, value] of Object.entries<number | undefined>(given)) {
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value < 0)
      throw new ConfigError.Option({
        message: `the hotspot threshold ${name} must be a finite number ≥ 0, got ${shownLimit(value)}`,
      });
    limits[name] = value;
  }
  return { ...HOTSPOT_THRESHOLDS, ...limits };
}

const SAFE_WORD = /^[\w@%+=:,./-]+$/u;

/** A name as one POSIX shell word: a pasted command never runs what the name carries. */
const shellWordOf = (value: string): string =>
  SAFE_WORD.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

function commandsOf(kind: HotspotKind, workflow: string): readonly string[] {
  const { samples } = ADVICE[kind];
  const of = `--workflow ${shellWordOf(workflow)}`;
  return [
    `npx agboss reflect hotspots ${of} --json`,
    ...(samples === undefined
      ? []
      : [`npx agboss reflect anomalies --bucket ${samples} ${of} --json`]),
    "npx agboss check",
  ];
}

function rankedOf(
  { workflow, totals }: WorkflowSummary,
  kind: HotspotKind,
  { severity, metrics, impact }: HotspotFinding,
  node?: string,
): Ranked {
  return {
    hotspot: {
      id: [kind, workflow, ...(node === undefined ? [] : [node])].map(idPart).join(":"),
      kind,
      severity,
      workflow,
      node,
      judgeFirstBlocked: totals.judgeHumanDisagreements > 0,
      metrics,
      discussionPrompts: ADVICE[kind].prompts,
      verificationCommands: commandsOf(kind, workflow),
      sampleExecutionIds: [],
    },
    rank: [SEVERITIES.indexOf(severity), KINDS.indexOf(kind), -impact],
  };
}

/** What people's disagreement with the judge makes of a workflow; its siblings are flagged by the same count. */
function driftOf(workflow: WorkflowSummary): readonly Ranked[] {
  const { judgeHumanDisagreements, judgePassedRuns, judgeFailedRuns } = workflow.totals;
  if (judgeHumanDisagreements < 1) return [];
  const metrics = { judgeHumanDisagreements, judgePassedRuns, judgeFailedRuns };
  return [
    rankedOf(workflow, "judge-human-drift", {
      severity: "critical",
      metrics,
      impact: judgeHumanDisagreements,
    }),
  ];
}

const byRank = (a: Ranked, b: Ranked): number =>
  a.rank[0] - b.rank[0] ||
  a.rank[1] - b.rank[1] ||
  a.rank[2] - b.rank[2] ||
  (a.hotspot.id < b.hotspot.id ? -1 : 1);

/** The hotspots of `workflows`, the most severe first, then by kind, by impact and by name. */
export function hotspotsOf(
  workflows: readonly WorkflowSummary[],
  thresholds: Partial<HotspotThresholds> = {},
): readonly ReflectionHotspot[] {
  const limits = limitsOf(thresholds);
  return workflows
    .flatMap((workflow) => [
      ...driftOf(workflow),
      ...Object.entries(workflow.nodes).flatMap(([name, node]) =>
        NODE_RULES.flatMap(([kind, rule]) => {
          const finding = rule(node, workflow, limits);
          return finding === undefined ? [] : [rankedOf(workflow, kind, finding, name)];
        }),
      ),
    ])
    .sort(byRank)
    .map(({ hotspot }) => hotspot);
}
