import type { AnomalyBucketKind } from "../infrastructure/reflection-rollup-types.js";
import type { HotspotKind } from "./hotspot-rules.js";

/** What a hotspot is discussed with (#1664): levers for a person and a coding agent to weigh, never an edit to apply. */

interface Advice {
  readonly prompts: readonly string[];
  /** The samples that show it, when the reservoir keeps any of its kind. */
  readonly samples?: AnomalyBucketKind;
}

/** The advice of each kind. */
export const ADVICE: Readonly<Record<HotspotKind, Advice>> = {
  "judge-human-drift": {
    prompts: [
      "People disagree with the judge: recalibrate the @Judge (its rubric, its examples, its model) before any prompt is changed against its verdicts.",
      "Which of the disagreements are the judge's mistake, and which show a case its rubric does not name?",
    ],
    samples: "judge-human-disagreement",
  },
  "tool-spin-hotspot": {
    prompts: [
      "Should executionLimits.loopPolicy stop this agent sooner, or does the task need more calls?",
      "Does the tool's refusal tell the model what to do instead, or could a @ToolInterceptor refuse the call by a precondition?",
    ],
    samples: "tool-spin",
  },
  "cycle-max-visits-saturation": {
    prompts: [
      "Could the deterministic part of the check move into the DTO, an @Action or a code @Judge, so the cycle converges?",
      "Does the node see its earlier attempts — historyOf(Dto, { maxPrevious }) — and is that enough or too much?",
    ],
    samples: "cycle-saturation",
  },
  "cost-pareto-hotspot": {
    prompts: [
      "Would a cheaper model profile keep the quality of this node? An A/B experiment answers it.",
      "Could a deterministic step or a decision model take part of its visits?",
    ],
  },
  "latency-bottleneck": {
    prompts: [
      "Could part of this node's work run in parallel or before it is needed?",
      "Would a faster model, a shorter context or fewer tool calls keep its quality?",
    ],
  },
  "prompt-cache-miss": {
    prompts: [
      "Does something that changes with every call stand before the stable part of the prompt?",
      "Are the tools and the context rendered in the same order in every call?",
    ],
  },
  "abandoned-pause-hotspot": {
    prompts: [
      "Does the pause reach the person who can answer, on a channel they read, with time enough?",
      "Does this decision need a person every time, or could a rule take the plain cases?",
    ],
    // no samples: the ring of its kind holds every failed run beside the abandoned pauses, and names neither
  },
};
