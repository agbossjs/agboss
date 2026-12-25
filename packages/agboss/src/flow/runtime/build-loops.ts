import { settledSaverOf, type BudgetMeter } from "../../budgets/execution-budgets.js";
import { agentDefinitions } from "../../graph/agent-definitions.js";
import {
  agentLoopGraph,
  noJudges,
  type AgentDefinition,
  type AgentLoopGraph,
} from "../../graph/agent-loop/index.js";
import type { GraphDeps } from "../../graph/deps.js";
import { RecursionDecider } from "../analyse/recursion.js";
import { answerReadingOf, loopPoliciesOf } from "./loop-policies.js";
import type { AgentLoops } from "./runners/agent.js";
import { seamApprovalOf } from "./seam-approval.js";
import { lastLevelAnswerTools, recursiveBranchOf } from "./soft-stop.js";

/**
 * Compiles each agent's loop graph for a workflow pass, adding a last-level variant for recursive
 * branches (`build.ts`, #264).
 */
export function agentLoops(
  deps: GraphDeps<string>,
  run: { readonly budgets: BudgetMeter },
): ReadonlyMap<string, AgentLoops> {
  const approval = seamApprovalOf(deps);
  const loopOf = (name: string, agent: AgentDefinition): AgentLoopGraph =>
    agentLoopGraph(
      {
        agent,
        bundle: deps.config.name,
        budgets: run.budgets,
        approval,
        judges: noJudges,
        ...loopPoliciesOf(deps, name, agent),
        observer: deps.observer,
      },
      settledSaverOf(deps.pause?.checkpointer, run.budgets),
    );
  const { recursion } = deps.graph.analysis;
  return new Map(
    [...agentDefinitions(deps)].map(([name, agent]) => {
      const branch = recursiveBranchOf(recursion, name, RecursionDecider.Agent);
      const own = { loop: loopOf(name, agent), files: answerReadingOf(deps, agent, run) };
      if (branch === undefined) return [name, own] as const;
      const answerTools = lastLevelAnswerTools(agent.answerTools, branch);
      return [name, { ...own, lastLevel: loopOf(name, { ...agent, answerTools }) }] as const;
    }),
  );
}
