/**
 * #1664: what a real application's runs leave in the rollups. No step is built by hand here: the node a run failed in, its
 * spend, the time a person took and a store that fails are the runtime's own. The recorder is not wired yet, so the run's end is
 * given one; everything below `keepExecutionRecord` is the real code.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { ReflectionRecorder } from "../../src/reflection/recorder.js";
import {
  callTool,
  replyWith,
  replyWithInvalidAnswer,
  routeTo,
  testWith,
} from "../../src/testing/index.js";
import { hours, usd } from "../../src/units/index.js";
import { HistoryTreasuryApplication } from "../flow/fixtures/execution-history.fixture.js";
import {
  PayOutTool,
  replyDesk,
  resetReplyDesk,
  TreasurerAgent,
  TreasuryWorkflowStart,
} from "../flow/fixtures/replies.fixture.js";
import {
  DoneFinish,
  DraftDto,
  EditApplication,
  EditorAgent,
  EditStart,
  GateRouter,
} from "../flow/runtime/fixtures/edit.workflow.js";
import {
  FetchTool,
  SearchTool,
  SpinAgent,
  SpinApplication,
  SpinStart,
  toolRuns,
} from "../graph/agent-loop/fixtures/loop-policy.fixture.js";
import { execute } from "../helpers/flow.js";
import { SETTINGS } from "./run-facts.js";
import { IN_MEMORY_STORES } from "../helpers/in-memory-stores.js";

const held = vi.hoisted((): { recorder?: unknown } => ({}));
vi.mock("../../src/app/execution-history.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/app/execution-history.js")>();
  const keep = actual.keepExecutionRecord;
  return {
    ...actual,
    keepExecutionRecord: (...[deps, state, end]: Parameters<typeof keep>) =>
      keep({ ...deps, reflection: held.recorder as ReflectionRecorder }, state, end),
  };
});

const warnings: string[] = [];
let store: InMemoryReflectionRollupRepository;
let recorder: ReflectionRecorder;

beforeEach(() => {
  vi.restoreAllMocks();
  warnings.length = 0;
  store = new InMemoryReflectionRollupRepository(new InMemoryDatabase());
  recorder = new ReflectionRecorder(store, SETTINGS, { warn: (code) => void warnings.push(code) });
  held.recorder = recorder;
  resetReplyDesk();
  toolRuns.clear();
});

/** The one bucket the runs left, once all of them are written. */
async function bucket() {
  await recorder.flush();
  const buckets = await store.queryBuckets({ scope: "primary" });
  expect(buckets).toHaveLength(1);
  return buckets[0];
}

const samples = () => store.listAnomalies({ tenantId: "default", limit: 9 });
const draft = (text: string) => replyWith(DraftDto, { text });

describe("the node a run failed in (#1664)", () => {
  testWith(EditApplication)(
    "a run its maxVisits ended counts the hit, the error and the visit on that node, once",
    async ({ app, mockModel }) => {
      mockModel(GateRouter).thenReturnAlways(routeTo(EditorAgent));
      mockModel(EditorAgent).thenReturn(draft("v1"), draft("v2"));

      await expect(execute(app, EditStart, { text: "a poem" })).rejects.toThrow();

      const kept = await bucket();
      expect(kept).toMatchObject({ totalRuns: 1, failedRuns: 1, cycleSaturatedRuns: 1 });
      expect(kept?.nodes["editor-agent"]).toMatchObject({ maxVisitsHits: 1, errors: 1 });
      expect(kept?.errorCodeCounts).toEqual({ "limit.visits": 1 });
      expect(await samples()).toMatchObject([
        { bucketKind: "cycle-saturation", primaryNode: "editor-agent" },
      ]);
    },
  );

  testWith(SpinApplication)(
    "a run a tool spin ended counts the spin and the visit on the agent",
    async ({ app, mockModel }) => {
      mockModel(SpinAgent).thenReturn(
        callTool(SearchTool, { query: "x" }),
        callTool(FetchTool, { id: "2" }),
        callTool(SearchTool, { query: "x" }),
        callTool(SearchTool, { query: "x" }),
      );

      await expect(execute(app, SpinStart, { text: "find x" })).rejects.toThrow();

      const kept = await bucket();
      expect(kept).toMatchObject({ toolSpinRuns: 1, failedRuns: 1 });
      // the start is a visit of its own, and spends nothing
      expect(Object.keys(kept?.nodes ?? {}).sort()).toEqual(["spin-agent", "spin-workflow-start"]);
      expect(kept?.nodes["spin-agent"]).toMatchObject({ visits: 1, errors: 1, toolSpins: 1 });
    },
  );

  testWith(EditApplication)(
    "what the failed visit spent is on its node, and in the run's total once",
    async ({ app, mockModel }) => {
      mockModel(GateRouter).thenReturnAlways(routeTo(EditorAgent));
      const editor = mockModel(EditorAgent);
      // no answer fits the output: the visit asks again until its repairs are used up, and fails with all it paid
      editor.thenReturnAlways(replyWithInvalidAnswer(DraftDto, { body: 7 }, { cost: usd(0.002) }));

      await expect(execute(app, EditStart, { text: "a poem" })).rejects.toThrow();

      const kept = await bucket();
      const paid = editor.requests.length * 2_000;
      expect(paid).toBeGreaterThan(0);
      expect(kept?.nodes["editor-agent"]).toMatchObject({
        visits: 1,
        errors: 1,
        spendMicros: paid,
      });
      expect(kept).toMatchObject({ failedRuns: 1, totalSpendMicros: paid });
    },
  );
});

describe("one run is one count (#1664)", () => {
  testWith(EditApplication)(
    "a finished run whose cleanup failed once is one finished run, with no incident",
    async ({ app, mockModel }) => {
      mockModel(GateRouter).thenReturn(routeTo(DoneFinish));
      mockModel(EditorAgent).thenReturn(draft("v1"));
      vi.spyOn(InMemoryExecutionTreeRepository.prototype, "deleteAllInTree").mockRejectedValueOnce(
        new Error("the store blinked"),
      );

      await execute(app, EditStart, { text: "a poem" }).catch(() => undefined);

      expect(await bucket()).toMatchObject({ totalRuns: 1, succeededRuns: 1, failedRuns: 0 });
      expect(await samples()).toEqual([]);
    },
  );
});

describe("a dry run (#1664)", () => {
  testWith(EditApplication)(
    "a simulated run is not one of the application's runs: nothing of it reaches the store",
    async ({ app, mockModel }) => {
      mockModel(GateRouter).thenReturn(routeTo(DoneFinish), routeTo(DoneFinish));
      mockModel(EditorAgent).thenReturn(draft("v1"), draft("v2"));

      await app.simulate(EditStart, { text: "a poem" } as never);
      await recorder.flush();
      expect(await store.queryBuckets({ scope: "include-canaries" })).toEqual([]);

      // the run after it is counted: the dry run left nothing behind
      await execute(app, EditStart, { text: "a poem" });
      expect(await bucket()).toMatchObject({ totalRuns: 1, succeededRuns: 1 });
    },
  );
});

describe("the time a person took (#1664)", () => {
  testWith(HistoryTreasuryApplication, IN_MEMORY_STORES)(
    "a run that waited 25 hours for an approval did not run 25 hours",
    async ({ app, clock, mockModel }) => {
      mockModel(TreasurerAgent).thenReturn(
        callTool(PayOutTool, { payee: "ann", amountCents: 1000 }),
        replyWith("Paid."),
      );
      await execute(app, TreasuryWorkflowStart, { text: "pay ann $10" });
      await clock.advance(hours(25));
      const pauseId = replyDesk.asks.at(-1)?.pauseId ?? "";
      await app.resume({ pauseId, decision: { approved: true } }, { actor: { id: "manager-17" } });
      await recorder.flush();

      const buckets = await store.queryBuckets({ scope: "primary" });
      const ended = buckets.filter((one) => one.totalRuns > 0);
      expect(buckets.reduce((sum, one) => sum + one.heldRuns, 0)).toBe(1);
      expect(ended).toHaveLength(1);
      expect(ended[0]?.durationBuckets.reduce((sum, count) => sum + count, 0)).toBe(1);
      expect(ended[0]?.durationBuckets.at(-1)).toBe(0);
    },
  );
});

describe("a store that fails (#1664)", () => {
  testWith(EditApplication)(
    "the caller is answered while the rollup store hangs",
    async ({ app, mockModel }) => {
      vi.spyOn(store, "recordRunDelta").mockReturnValue(new Promise(() => undefined));
      mockModel(GateRouter).thenReturn(routeTo(DoneFinish));
      mockModel(EditorAgent).thenReturn(draft("v1"));

      await expect(execute(app, EditStart, { text: "a poem" })).resolves.toBeDefined();
      expect(warnings).toEqual([]);
    },
  );

  testWith(HistoryTreasuryApplication, IN_MEMORY_STORES)(
    "a history that cannot be saved loses no rollup",
    async ({ app, mockModel }) => {
      vi.spyOn(InMemoryExecutionHistoryRepository.prototype, "save").mockRejectedValue(
        new Error("the history is down"),
      );
      mockModel(TreasurerAgent).thenReturn(replyWith("Nothing to pay."));

      await execute(app, TreasuryWorkflowStart, { text: "hello" });

      expect(await bucket()).toMatchObject({ totalRuns: 1, succeededRuns: 1 });
    },
  );
});
