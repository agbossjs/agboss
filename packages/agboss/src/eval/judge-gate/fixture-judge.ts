import type { BuiltApplication } from "../../application/create-app.js";
import type { Class } from "../../components/injection.js";
import { bareRecordOf, ComponentKind } from "../../flow/runtime/records.js";
import { totalCost, type UsageRecord } from "../../finops/usage.js";
import { caseContextValuesOf } from "../run/case-frame.js";
import { judgeVerdictOn, type JudgedTurn } from "../run/judge-check.js";
import type { JudgeFixture } from "./fixtures.js";
import { criterionLoaderOf } from "./judge-world.js";
import type { JudgeOnce } from "./run.js";

/** Where a fixture's criterion reads its variables, and who is told what each run cost, one that gave no verdict too. */
export interface FixtureJudgeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly onSpent?: (spent: readonly UsageRecord[]) => void;
}

/**
 * The application's own judge as the Judge Gate's `judgeOnce` (#871): a fixture is the turn the judge
 * reads — the finish's output, the task, the tool calls, retrievals and thread — and the judge runs as an
 * eval check runs it, in the frame of the workflow that has the fixture's finish, on the application's
 * models. A run that threw, or a fixture the judge does not judge, gives no verdict (a rejection): the
 * gate counts it as a trial without one, never as a failed answer.
 */
export function fixtureJudgeOf(
  built: Pick<BuiltApplication, "assembled" | "workflows">,
  judge: Class<object>,
  suiteProvider?: Class,
  { env = process.env, onSpent }: FixtureJudgeOptions = {},
): JudgeOnce {
  return async (fixture: JudgeFixture, run: number) => {
    const workflow = built.workflows.find(
      (one) => one.deps.graph.nodes.get(fixture.finish)?.declaration !== undefined,
    );
    if (workflow === undefined)
      throw new TypeError(`no workflow of the application has the finish ${fixture.finish}`);
    const { deps } = workflow;
    const id = `judge-gate-${fixture.id}-${String(run)}`;
    const turn: JudgedTurn = {
      executionId: id,
      threadId: id,
      values: caseContextValuesOf(deps, { tenant: fixture.tenant, execution: fixture.execution }),
      finish: bareRecordOf(fixture.finish, ComponentKind.WorkflowFinish),
      output: fixture.output,
      task: fixture.task,
      toolCalls: fixture.toolCalls ?? [],
      toolCallsByTurn: [{ turn: 0, calls: fixture.toolCalls ?? [] }],
      retrievals: fixture.retrievals ?? [],
      history: fixture.history ?? [],
    };
    const loader = criterionLoaderOf(built.assembled, deps.config.name, env)();
    const spent: UsageRecord[] = [];
    try {
      const { verdict } = await judgeVerdictOn(deps, judge, turn, suiteProvider, loader, spent);
      return { passed: verdict.passed, spentUsd: totalCost(spent) };
    } finally {
      onSpent?.(spent);
    }
  };
}
