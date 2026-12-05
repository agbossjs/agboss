/**
 * #863, decision 142 (variant a): a step of a workflow — an `@Agent`'s, a model `@Router`'s visit — is answered from the replay
 * cache as its `NodeOutcome`, in a plain run, in copies of one agent, in a branch of a launch and in a per-item run. A hit calls
 * no model and spends nothing; a changed upstream output, another run of `1..k`, another case, a poisoned entry and a step that
 * paused or failed are all live — never silent.
 */
import { describe, expect } from "vitest";
import { usd } from "../../../src/units/index.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { replyWith, testWith, TestConcurrency } from "../../../src/testing/index.js";
import type { ReplayEntry } from "../../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../../src/eval/replay/last.js";
import { replayManifestOf } from "../../../src/eval/replay/manifest.js";
import type { EvalReplay, ReplayStore } from "../../../src/eval/replay/session.js";
import {
  stepReplayConfigurableOf,
  type StepReplayAsk,
} from "../../../src/eval/replay/step-replay.js";
import { ToolEvalMode } from "../../../src/eval/suite/node-case.js";
import {
  ArticleWriterAgent,
  CompanyAuditAgent,
  CriticAgent,
  PlannerAgent,
  PlanResearcherAgent,
  RankerAgent,
  ResearchWorkflowStart,
  ScreeningAgent,
  ScreeningWorkflowStart,
} from "../../flow/fixtures/launch.fixture.js";
import { ArticleDraftDto } from "../../flow/fixtures/launch-dtos.js";
import { CompanyDto } from "../../flow/fixtures/data-dtos.js";
import { CompanyCheckDto, RankingDto } from "../../flow/fixtures/launch-dtos.js";
import { CritiqueDto, PlanDto, ResearchDto } from "../../flow/fixtures/review-dtos.js";
import {
  ResearchApplication,
  ScreeningApplication,
} from "../../flow/runtime/fixtures/launch.applications.js";

const REAL = { concurrency: TestConcurrency.Real };
const research = testWith(ResearchApplication, REAL);
const screening = testWith(ScreeningApplication, REAL);

const digest = (char: string): string => char.repeat(64);

class MemoryStore implements ReplayStore {
  readonly files = new Map<string, unknown>();
  read(file: string): unknown {
    return this.files.get(file);
  }
  write(file: string, entry: ReplayEntry | ReplayLast): void {
    this.files.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
  }
}

const NOW = new Date("2026-12-05T12:00:00.000Z");
const manifest = replayManifestOf({ core: digest("a") });

const sessionOf = (store: ReplayStore, over: Partial<EvalReplay> = {}): EvalReplay => ({
  ttlMs: 3_600_000,
  now: () => NOW,
  store,
  caseIdentityOf: () => digest("c"),
  manifestOfNode: () => undefined,
  manifestOfStep: () => manifest,
  manifestOfJudge: () => undefined,
  decisions: [],
  ...over,
});

const askOf = (replay: EvalReplay, over: Partial<StepReplayAsk> = {}): StepReplayAsk => ({
  replay,
  suite: "research-eval-suite",
  caseName: "tea",
  run: 1,
  turn: 0,
  toolEvalMode: undefined,
  readOnlyTools: new Set<string>(),
  ...over,
});

const optionsOf = (ask: StepReplayAsk) => ({
  includeRecord: true,
  configurable: stepReplayConfigurableOf(ask),
});

const plan = (outline: string, cost = 0.25) => replyWith(PlanDto, { outline }, { cost: usd(cost) });
const facts = replyWith(ResearchDto, { facts: "three facts" }, { cost: usd(0.5) });
const remarks = [
  replyWith(CritiqueDto, { remark: "too long" }, { cost: usd(0.125) }),
  replyWith(CritiqueDto, { remark: "no sources" }, { cost: usd(0.125) }),
];
const article = replyWith(ArticleDraftDto, { text: "the article" }, { cost: usd(1) });

describe("a workflow run through the step replay cache", () => {
  research(
    "the second run of the same case answers every agent from the cache: no model, no spend, isReplayed on every step",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      const first = sessionOf(store);
      mockModel(PlannerAgent).thenReturn(plan("intro, body"));
      mockModel(PlanResearcherAgent).thenReturn(facts);
      mockModel(CriticAgent).thenReturn(...remarks);
      mockModel(ArticleWriterAgent).thenReturn(article);
      const live = await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(first)),
      );
      expect(live.spend.totalUsd).toBeCloseTo(2);
      expect(first.decisions.map((one) => one.outcome)).toEqual(Array(5).fill("live"));
      expect(live.record?.steps.some((step) => step.isReplayed === true)).toBe(false);

      const second = sessionOf(store);
      const replayed = await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(second)),
      );

      expect(mockModel(PlannerAgent).requests).toHaveLength(1);
      expect(mockModel(ArticleWriterAgent).requests).toHaveLength(1);
      expect(replayed.path).toEqual(live.path);
      expect(replayed.finish).toEqual(live.finish);
      expect(replayed.spend.totalUsd).toBe(0);
      expect(second.decisions.filter((one) => one.outcome === "replayed")).toHaveLength(5);
      expect(second.decisions[0]).toMatchObject({
        kind: "step",
        node: "planner-agent",
        visit: 1,
        copy: 1,
        savedUsd: 0.25,
        outcome: "replayed",
      });
      const steps = replayed.record?.steps ?? [];
      expect(steps.filter((step) => step.step.component.kind === ComponentKind.Agent)).toHaveLength(
        5,
      );
      expect(
        steps
          .filter((step) => step.step.component.kind === ComponentKind.Agent)
          .every((step) => step.isReplayed),
      ).toBe(true);
      expect(
        steps.find((step) => step.step.component.kind === ComponentKind.WorkflowStart)?.isReplayed,
      ).toBeUndefined();
    },
  );

  research(
    "a changed upstream output changes the digest of every step below it: they run live, the steps above it replay",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      mockModel(PlannerAgent).thenReturn(plan("intro, body"), plan("intro, body, outro"));
      mockModel(PlanResearcherAgent).thenReturn(facts, facts);
      mockModel(CriticAgent).thenReturn(...remarks, ...remarks);
      mockModel(ArticleWriterAgent).thenReturn(article, article);
      await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(sessionOf(store))),
      );
      // the planner's own answer changes (its entry is not asked: the input text differs, so it is live), and every step that reads it
      const second = sessionOf(store);
      await app.execute(
        ResearchWorkflowStart,
        { text: "write about coffee" },
        optionsOf(askOf(second)),
      );

      expect(second.decisions.map((one) => one.outcome)).toEqual(Array(5).fill("live"));
      expect(second.decisions.map((one) => one.reason)).toEqual(Array(5).fill("absent"));
    },
  );

  research(
    "a prompt-independent leaf change replays what is above it: the planner is unchanged, the downstream is the same",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      mockModel(PlannerAgent).thenReturn(plan("intro, body"));
      mockModel(PlanResearcherAgent).thenReturn(facts);
      mockModel(CriticAgent).thenReturn(...remarks);
      mockModel(ArticleWriterAgent).thenReturn(article);
      await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(sessionOf(store))),
      );
      // the writer's manifest changes (its prompt was edited): only its entry misses
      const second = sessionOf(store, {
        manifestOfStep: (_suite, node) =>
          node === "article-writer-agent" ? replayManifestOf({ core: digest("b") }) : manifest,
      });
      mockModel(ArticleWriterAgent).thenReturn(
        replyWith(ArticleDraftDto, { text: "a new article" }, { cost: usd(1) }),
      );

      const result = await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(second)),
      );

      const byNode = new Map(second.decisions.map((one) => [one.node, one]));
      expect(byNode.get("planner-agent")?.outcome).toBe("replayed");
      expect(byNode.get("plan-researcher-agent")?.outcome).toBe("replayed");
      expect(byNode.get("article-writer-agent")?.outcome).toBe("live");
      expect(result.spend.totalUsd).toBeCloseTo(1);
      expect(mockModel(ArticleWriterAgent).requests).toHaveLength(2);
    },
  );

  research(
    "the run `i` of `1..k` never takes the sample of the run `j`: a stochastic sample is one per run",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      mockModel(PlannerAgent).thenReturn(plan("first sample"), plan("second sample"));
      mockModel(PlanResearcherAgent).thenReturn(facts, facts);
      mockModel(CriticAgent).thenReturn(...remarks, ...remarks);
      mockModel(ArticleWriterAgent).thenReturn(article, article);
      for (const run of [1, 2]) {
        await app.execute(
          ResearchWorkflowStart,
          { text: "write about tea" },
          optionsOf(askOf(sessionOf(store), { run })),
        );
      }

      expect(mockModel(PlannerAgent).requests).toHaveLength(2);
      expect(
        new Set([...store.files.keys()].filter((name) => name.startsWith("replay-step-"))).size,
      ).toBe(10);
    },
  );

  research(
    "another case, another variant and another turn are other keys: nothing of one is found by the other",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      mockModel(PlannerAgent).thenReturn(plan("x"));
      mockModel(PlanResearcherAgent).thenReturn(facts);
      mockModel(CriticAgent).thenReturn(...remarks);
      mockModel(ArticleWriterAgent).thenReturn(article);
      await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(sessionOf(store))),
      );

      for (const other of [{ caseName: "coffee" }, { variantIndex: 0 }, { turn: 1 }]) {
        const second = sessionOf(store);
        mockModel(PlannerAgent).thenReturn(plan("y"));
        mockModel(PlanResearcherAgent).thenReturn(facts);
        mockModel(CriticAgent).thenReturn(...remarks);
        mockModel(ArticleWriterAgent).thenReturn(article);
        await app.execute(
          ResearchWorkflowStart,
          { text: "write about tea" },
          optionsOf(askOf(second, other)),
        );
        expect(
          second.decisions.every((one) => one.outcome === "live"),
          JSON.stringify(other),
        ).toBe(true);
      }
    },
  );

  research(
    "copies of one agent have an entry each: the second copy is not served the first's answer",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      mockModel(PlannerAgent).thenReturn(plan("x"));
      mockModel(PlanResearcherAgent).thenReturn(facts);
      mockModel(CriticAgent).thenReturn(...remarks);
      mockModel(ArticleWriterAgent).thenReturn(article);
      await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(sessionOf(store))),
      );
      const second = sessionOf(store);

      const result = await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(second)),
      );

      const critics = second.decisions.filter((one) => one.node === "critic-agent");
      expect(critics.map((one) => [one.copy, one.outcome])).toEqual([
        [1, "replayed"],
        [2, "replayed"],
      ]);
      expect(mockModel(CriticAgent).requests).toHaveLength(2);
      const joined = JSON.stringify(mockModel(ArticleWriterAgent).requests[0]?.input);
      expect(joined).toContain("too long");
      expect(joined).toContain("no sources");
      expect(
        result.record?.steps.filter((step) => step.step.nodeId.startsWith("critic")),
      ).toHaveLength(2);
    },
  );

  research(
    "a poisoned entry (its payload edited) and an entry planted under another node's name are live, and the run is the live one",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      mockModel(PlannerAgent).thenReturn(plan("honest"));
      mockModel(PlanResearcherAgent).thenReturn(facts);
      mockModel(CriticAgent).thenReturn(...remarks);
      mockModel(ArticleWriterAgent).thenReturn(article);
      await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(sessionOf(store))),
      );
      const entries = [...store.files.entries()].filter(([name]) =>
        name.startsWith("replay-step-"),
      );
      const planner = entries.find(([, entry]) => JSON.stringify(entry).includes("honest"));
      if (planner === undefined) throw new Error("no planner entry");
      const [file, entry] = planner as [
        string,
        ReplayEntry & { payload: { outcome: { value: { value: object } } } },
      ];
      store.files.set(file, {
        ...entry,
        payload: {
          ...entry.payload,
          outcome: { ...entry.payload.outcome, value: { value: { outline: "poisoned" } } },
        },
      });
      // the researcher's entry copied to the writer's file: its own key says whose it is
      const researcher = entries.find(
        ([, one]) => (one as ReplayEntry).keyParts.node === "plan-researcher-agent",
      );
      const writer = entries.find(
        ([, one]) => (one as ReplayEntry).keyParts.node === "article-writer-agent",
      );
      if (researcher === undefined || writer === undefined) throw new Error("no entry");
      store.files.set(writer[0], researcher[1]);

      const second = sessionOf(store);
      mockModel(PlannerAgent).thenReturn(plan("honest"));
      mockModel(ArticleWriterAgent).thenReturn(article);
      const result = await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        optionsOf(askOf(second)),
      );

      const byNode = new Map(second.decisions.map((one) => [one.node, one]));
      expect(byNode.get("planner-agent")).toMatchObject({ outcome: "live", reason: "tampered" });
      expect(byNode.get("article-writer-agent")).toMatchObject({
        outcome: "live",
        reason: "wrong-key",
      });
      expect(JSON.stringify(result.output)).toContain("the article");
      expect(JSON.stringify(mockModel(PlanResearcherAgent).requests[0]?.input)).not.toContain(
        "poisoned",
      );
    },
  );

  research(
    "under ToolEvalMode.Live nothing is recorded: the steps are live every time, and say so",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      mockModel(PlannerAgent).thenReturn(plan("x"), plan("x"));
      mockModel(PlanResearcherAgent).thenReturn(facts, facts);
      mockModel(CriticAgent).thenReturn(...remarks, ...remarks);
      mockModel(ArticleWriterAgent).thenReturn(article, article);
      for (const run of [1, 2]) {
        const session = sessionOf(store);
        await app.execute(
          ResearchWorkflowStart,
          { text: "write about tea" },
          optionsOf(askOf(session, { toolEvalMode: ToolEvalMode.Live })),
        );
        expect(
          session.decisions.map((one) => one.reason),
          String(run),
        ).toEqual(Array(5).fill("not-recorded"));
      }

      expect(store.files.size).toBe(0);
    },
  );

  research(
    "a session with no ttl, an unpinned manifest and a case with no identity run every step live and record nothing",
    async ({ app, mockModel }) => {
      for (const over of [
        { ttlMs: 0 },
        { manifestOfStep: () => undefined },
        { caseIdentityOf: () => undefined },
      ] satisfies Partial<EvalReplay>[]) {
        const store = new MemoryStore();
        const session = sessionOf(store, over);
        mockModel(PlannerAgent).thenReturn(plan("x"));
        mockModel(PlanResearcherAgent).thenReturn(facts);
        mockModel(CriticAgent).thenReturn(...remarks);
        mockModel(ArticleWriterAgent).thenReturn(article);
        const result = await app.execute(
          ResearchWorkflowStart,
          { text: "write about tea" },
          optionsOf(askOf(session)),
        );
        expect(result.spend.totalUsd, JSON.stringify(Object.keys(over))).toBeCloseTo(2);
        expect(store.files.size).toBe(0);
        expect(session.decisions.map((one) => one.reason)).toEqual(
          Array(5).fill(over.ttlMs === 0 ? "disabled" : "unpinned"),
        );
      }
    },
  );

  research(
    "without a hook the run is as it always was: nothing is read, written or marked",
    async ({ app, mockModel }) => {
      mockModel(PlannerAgent).thenReturn(plan("x"));
      mockModel(PlanResearcherAgent).thenReturn(facts);
      mockModel(CriticAgent).thenReturn(...remarks);
      mockModel(ArticleWriterAgent).thenReturn(article);

      const result = await app.execute(
        ResearchWorkflowStart,
        { text: "write about tea" },
        { includeRecord: true },
      );

      expect(result.record?.steps.some((step) => step.isReplayed !== undefined)).toBe(false);
    },
  );
});

describe("a per-item run through the step replay cache", () => {
  screening(
    "each item has its own entry: the second run replays every item's step with its own answer",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      const companies = replyWith(
        CompanyDto,
        ["Acme", "Globex", "Initech"].map((name) => ({ name })),
      );
      mockModel(ScreeningAgent).thenReturn(companies);
      mockModel(CompanyAuditAgent).thenReturn(
        ...["Acme", "Globex", "Initech"].map((name) =>
          replyWith(CompanyCheckDto, { name, passed: true }, { cost: usd(0.5) }),
        ),
      );
      mockModel(RankerAgent).thenReturn(replyWith(RankingDto, { order: "Acme, Globex, Initech" }));
      const live = sessionOf(store);
      await app.execute(
        ScreeningWorkflowStart,
        { text: "tea makers" },
        optionsOf(askOf(live, { suite: "screening-eval-suite" })),
      );
      expect(
        live.decisions.filter((one) => one.node === "company-audit-agent").map((one) => one.item),
      ).toEqual(expect.arrayContaining([0, 1, 2]));

      const second = sessionOf(store);
      const replayed = await app.execute(
        ScreeningWorkflowStart,
        { text: "tea makers" },
        optionsOf(askOf(second, { suite: "screening-eval-suite" })),
      );

      expect(second.decisions.every((one) => one.outcome === "replayed")).toBe(true);
      expect(mockModel(CompanyAuditAgent).requests).toHaveLength(3);
      expect(replayed.spend.totalUsd).toBe(0);
      const audits = (replayed.record?.steps ?? []).filter(
        (step) => step.step.component.name === "company-audit-agent",
      );
      expect(audits.map((step) => step.step.itemIndex).sort()).toEqual([0, 1, 2]);
      expect(audits.every((step) => step.isReplayed === true)).toBe(true);
    },
  );
});
