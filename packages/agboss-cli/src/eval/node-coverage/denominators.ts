/** What each figure of the coverage report counts (#867), in words: a reader never has to guess a denominator. */
export const DENOMINATORS: Readonly<Record<string, string>> = {
  declared:
    "cases of suites that exercise the node, by what they are: approved, draft, stale or retired. A suite of one node declares its target; a suite of a workflow declares every node of that workflow. Only approved cases count (an unsigned hand-written case counts on Day 0 only, before the project's first baseline)",
  live: "approved cases with at least one visit of the node that ran live (not replayed), and those visits",
  assertions:
    "approved cases whose live visit of the node had at least one check that ran attributed to it. A suite of one node attributes every check that ran to its target; a suite of a workflow attributes its tool expectations to the nodes that made the calls; its judges and retrieval judge the whole run and belong to no node",
  replayed:
    "visits that a replay satisfied (#863): never live execution and never an assertion of the node",
  runs: "the runs planned, executed and skipped of the approved cases that visited the node; a skipped run leaves pass@k unknown and the stability figures incomplete",
  health:
    "spend, tokens and retries over every case that visited the node, approved or not; the latency percentiles are of the cases' mean visit time, nearest rank",
  slices:
    "the pass rate of the executed runs of the approved cases that visited the node, by cohort; the delta is against the baseline",
  "no-blind-nodes":
    "a node is blind unless it is verified; the gate fails on any blind node of the selection",
};
