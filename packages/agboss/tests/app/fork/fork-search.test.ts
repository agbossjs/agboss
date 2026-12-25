/**
 * #1621, security — a fork that is given the source's kept answers (`boundaryMode`) is given the answer of the very same
 * call and of no other: a search is its query with its `topK`, scope and filter, wherever it is made (an action's own, an
 * agent's before its first model call); a record that does not say what it asked answers none; and two inputs that a mask
 * shows as one are not taken for one.
 */
import { beforeEach, describe, expect } from "vitest";
import type { ForkExecutionRequest } from "../../../src/app/fork-types.js";
import { SimulationError } from "../../../src/core/error-families/simulation-errors.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import {
  callTool,
  replyWith,
  testWith,
  type WorkflowFixtures,
} from "../../../src/testing/index.js";
import { RagScope } from "../../../src/rag/index.js";
import { execute } from "../../helpers/flow.js";
import { expireHistory } from "./fork-loop-run.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  AnswerSearchAgent,
  desk,
  ForkAccountTool,
  ForkSearchAnswerDto,
  ForkSearchApplication,
  ForkSearchPlanDto,
  ForkSearchStart,
  PlanSearchAgent,
  resetSearches,
  searched,
} from "./fork-search.fixture.js";

sqliteFilePerTest();
const test = testWith(ForkSearchApplication, { storage: "listed" });
type Fixtures = Pick<WorkflowFixtures, "app" | "mockModel">;
type Mode = NonNullable<ForkExecutionRequest["boundaryMode"]>;

const TOPIC = { topic: "refunds", asker: "Ann Margaret Smith" };
const PLAN = { query: "refunds", limit: 2, region: "eu" };
const ANSWER = replyWith(ForkSearchAnswerDto, { answer: "ok" });
const REPLAY: Mode = "replay-then-live";
const FROM_PLAN = "plan-search-agent";
const FROM_ANSWER = "answer-search-agent";

beforeEach(resetSearches);

/** A finished run: the plan's search in the sales desk's scope, the agent's own, and what the agent was scripted. */
async function ranSearch({ app, mockModel }: Fixtures, account?: string) {
  const plan = mockModel(PlanSearchAgent).thenReturn(replyWith(ForkSearchPlanDto, PLAN));
  const answer = mockModel(AnswerSearchAgent).thenReturn(
    ...(account === undefined ? [] : [callTool(ForkAccountTool, { holder: account })]),
    ANSWER,
  );
  const { executionId } = await execute(app, ForkSearchStart, TOPIC);
  const made = searched.splice(0);
  expect(made).toHaveLength(2);
  return { executionId, plan, answer, made };
}

const recordOf = async (
  { app }: Pick<Fixtures, "app">,
  executionId: string,
): Promise<ExecutionHistoryRecord> => {
  const record = await app
    .resolve(ExecutionHistoryRepository)
    .findByTenantIdAndExecutionId("default", executionId);
  if (record === undefined) throw new Error("no record");
  return record;
};

/** What the answering agent was shown, as text. */
const shownTo = (agent: { readonly lastRequest: unknown }): string =>
  JSON.stringify(agent.lastRequest);

describe("#1621 security: a kept search answers the very same search only", () => {
  for (const boundaryMode of [REPLAY, "frozen"] as const)
    test(`unchanged, nothing is searched again: ${boundaryMode}`, async ({ app, mockModel }) => {
      const { executionId, plan, answer } = await ranSearch({ app, mockModel });
      plan.thenReturn(replyWith(ForkSearchPlanDto, PLAN));
      answer.thenReturn(ANSWER);

      const forked = await app.fork({ executionId, fromStep: FROM_PLAN, boundaryMode });

      expect(searched).toEqual([]);
      expect(shownTo(answer)).toContain("sales/any passage 1");
      // the action's own answer, whole, and the agent's search
      expect(forked.fork.replay).toEqual({ hits: 2, misses: 0 });
    });

  for (const [what, changed, found] of [
    ["topK", { limit: 1 }, { topK: 1, region: "eu", scopeId: "sales" }],
    ["filter", { region: "us" }, { topK: 2, region: "us", scopeId: "sales" }],
  ] as const)
    test(`another ${what} of the same query is searched, not served`, async ({
      app,
      mockModel,
    }) => {
      const { executionId, plan, answer } = await ranSearch({ app, mockModel });
      const scripted = replyWith(ForkSearchPlanDto, { ...PLAN, ...changed });
      plan.thenReturn(scripted, scripted);
      answer.thenReturn(ANSWER);

      const forked = await app.fork({
        executionId,
        fromStep: FROM_PLAN,
        boundaryMode: REPLAY,
      });

      // the action's; the agent's own asks with what the action found, another query
      expect(searched).toHaveLength(2);
      expect(searched[0]).toEqual({ query: "refunds", ...found });
      expect(shownTo(answer)).toContain(`sales/${found.region} passage 1`);
      expect(shownTo(answer)).not.toContain("sales/eu passage 2");
      expect(forked.fork.replay).toEqual({ hits: 0, misses: 3 });
      searched.length = 0;
      await expect(
        app.fork({ executionId, fromStep: FROM_PLAN, boundaryMode: "frozen" }),
      ).rejects.toBeInstanceOf(SimulationError.Refused);
      expect(searched).toEqual([]);
    });

  test("another scope sees no passage of the first one, before an agent's first model call too", async ({
    app,
    mockModel,
  }) => {
    const { executionId, answer } = await ranSearch({ app, mockModel });
    desk.id = "legal";
    answer.thenReturn(ANSWER);
    const asked = answer.requests.length;

    const request = { executionId, fromStep: FROM_ANSWER } as const;
    await expect(app.fork({ ...request, boundaryMode: "frozen" })).rejects.toMatchObject({
      code: "simulation.refused",
      details: { seam: "fork.rag" },
    });
    expect(searched).toEqual([]);
    expect(answer.requests).toHaveLength(asked);

    await app.fork({ ...request, boundaryMode: REPLAY });

    expect(searched).toMatchObject([{ topK: 1, scopeId: "legal" }]);
    expect(shownTo(answer)).toContain("legal/any passage 1");
    expect(shownTo(answer)).not.toContain("sales/any");
  });

  test("a kept search with the same query and another topK, made before the fork, answers none after it", async ({
    app,
    mockModel,
  }) => {
    const { executionId, answer } = await ranSearch({ app, mockModel });
    answer.thenReturn(ANSWER);
    const record = await recordOf({ app }, executionId);
    await expireHistory(app);
    const wider = {
      ...record,
      retrievals: record.retrievals.map((one) => ({
        ...one,
        search: { topK: 2, scope: RagScope.Custom, scopeId: one.search?.scopeId ?? "" },
      })),
    };

    await app.fork({
      executionId,
      fromStep: FROM_ANSWER,
      records: [wider],
      boundaryMode: REPLAY,
    });

    expect(searched).toMatchObject([{ topK: 1, region: undefined }]);
  });

  test("a record that does not say what it asked answers none", async ({ app, mockModel }) => {
    const { executionId, answer } = await ranSearch({ app, mockModel });
    answer.thenReturn(ANSWER);
    const record = await recordOf({ app }, executionId);
    await expireHistory(app);
    const old = {
      ...record,
      retrievals: record.retrievals.map(({ search: _, ...retrieval }) => retrieval),
    };
    const request = { executionId, fromStep: FROM_ANSWER, records: [old] } as const;

    await expect(app.fork({ ...request, boundaryMode: "frozen" })).rejects.toBeInstanceOf(
      SimulationError.Refused,
    );
    expect(searched).toEqual([]);
    await app.fork({ ...request, boundaryMode: REPLAY });
    expect(searched).toHaveLength(1);
  });
});

describe("#1621 security: a kept call whose input a mask hid", () => {
  test("is no answer for another one's: the tool runs, and a frozen fork is refused", async ({
    app,
    mockModel,
  }) => {
    const { executionId, answer } = await ranSearch({ app, mockModel }, "Ann Margaret Smith");
    expect(desk.accounts).toEqual(["Ann Margaret Smith"]);
    const other = callTool(ForkAccountTool, { holder: "Bob Marley" });
    answer.thenReturn(other, ANSWER, other);
    const request = { executionId, fromStep: FROM_ANSWER } as const;

    await app.fork({ ...request, boundaryMode: REPLAY });

    expect(desk.accounts).toEqual(["Ann Margaret Smith", "Bob Marley"]);
    await expect(app.fork({ ...request, boundaryMode: "frozen" })).rejects.toBeInstanceOf(
      SimulationError.Refused,
    );
    // refused at the tool: the model is not asked again
    expect(answer.requests).toHaveLength(5);
    expect(desk.accounts).toHaveLength(2);
  });
});
