/**
 * #1477: `agboss eval shadow-replay` — 100 kept executions of the fixture desk (a model router, a lookup tool, a refund
 * behind an owner's approval, a knowledge base, an audit action, a thread memory, emails tokenized) replayed through the
 * `next` profile. Zero requests reach anything but the model provider; the production desk's tools, action and knowledge
 * base never run; its SQLite history is the same after; every divergence has its exact kind; no address appears.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ShadowDivergenceKind,
  historyRecordsOf,
  openExecutionHistory,
} from "@agboss/core/internal";
import { agboss, envelope, type AgbossCall } from "./agboss.js";
import {
  EXPECTED_DIVERGENCE,
  countingHttp,
  countingTcp,
  productionEnv,
  productionExport,
  type Counted,
} from "../../../agboss/tests/eval/shadow/world.js";
import { shadowWorld } from "../../../agboss/tests/eval/shadow/fixtures/shadow-model.js";
import {
  ShadowReplayApplication,
  productionEffects,
} from "../../../agboss/tests/eval/shadow/fixtures/shadow.application.js";
import type { ShadowReport } from "../../src/eval/shadow-report.js";

const APPLICATION = new URL(
  "../../../agboss/tests/eval/shadow/fixtures/shadow.application.ts",
  import.meta.url,
).pathname;
const SHADOW = [
  "eval",
  "shadow-replay",
  "--application",
  APPLICATION,
  "--profile",
  "next",
] as const;

let world: { readonly dir: string; readonly file: string };
let model: Counted;
let webhook: Counted;
let socket: Counted;

beforeAll(async () => {
  world = await productionExport();
  [model, webhook, socket] = await Promise.all([countingHttp(), countingHttp(), countingTcp()]);
  Object.assign(shadowWorld, {
    modelUrl: model.url,
    rogueUrl: webhook.url,
    socketPort: socket.port,
  });
}, 120_000);

afterAll(async () => {
  Object.assign(shadowWorld, { modelUrl: "", rogueUrl: "", socketPort: 0 });
  await Promise.all([model.close(), webhook.close(), socket.close()]);
});

const run = (args: readonly string[]): Promise<AgbossCall> =>
  agboss([...SHADOW, ...args], world.dir, productionEnv(world.dir));
const reportOf = (call: AgbossCall): ShadowReport => envelope(call).result as ShadowReport;

let plainCall: AgbossCall;
let before: { readonly effects: typeof productionEffects; readonly modelCalls: number };
/**
 * The plain replay of the export (`--records <file> --max-spend 10 --report <file> --json`), run once for the tests that
 * read it (#1635): a replay of the 100 traces takes 13-28 s on a loaded CI runner. A replay changes nothing the next one
 * reads (the production history is read-only: "reads the live history read-only" asserts it), so one run is every reader's
 * evidence.
 */
beforeAll(async () => {
  before = { effects: { ...productionEffects }, modelCalls: shadowWorld.modelCalls };
  const report = join(world.dir, "shadow.json");
  const args = ["--records", world.file, "--max-spend", "10", "--report", report, "--json"];
  plainCall = await run(args);
}, 120_000);

/** A file of the export's records whose thread the pattern names. */
function recordsOf(threads: RegExp, name: string): string {
  const kept = readFileSync(world.file, "utf8")
    .split("\n")
    .filter((line) => {
      if (line === "") return false;
      const record = JSON.parse(line) as { readonly threadId?: string; executionId: string };
      return !record.executionId.startsWith("x-") && threads.test(record.threadId ?? "");
    });
  const file = join(world.dir, name);
  writeFileSync(file, `${kept.join("\n")}\n`);
  return file;
}
/** What the judges tell apart, 20 of the 100: 5 normal, the 8 turns of the threads, 5 refunds, a hand-over, an error. */
const JUDGED = /^t-(?:normal-[0-4]|thread-\d|refund-\d|handover-0|error-0)$/u;
/** Every case but 49 of the 59 normal ones: 51 of the 100. */
const EVERY_KIND = /^t-(?:normal-\d|(?!normal-).*)$/u;

/** The production history as it stands: every record of the tenant, in order. */
async function productionHistory(): Promise<string> {
  const opened = await openExecutionHistory(ShadowReplayApplication, {
    processEnv: productionEnv(world.dir),
  });
  try {
    const records: unknown[] = [];
    const reading = { from: new Date(0), to: new Date("9999-01-01"), tenantId: "acme" };
    for await (const record of historyRecordsOf(opened.history, {
      ...reading,
      includeRunning: true,
    }))
      records.push(record);
    return JSON.stringify(records);
  } finally {
    await opened.close();
  }
}

describe("#1477 AC1: eval shadow-replay", () => {
  it("replays 100 traces with 0 non-model network calls & classifies all 7 kinds", () => {
    const { effects, modelCalls: calls } = before;

    expect(plainCall.code).toBe(0);
    const result = reportOf(plainCall);
    expect(result).toMatchObject({
      kind: "agboss.shadow-replay",
      schemaVersion: 1,
      profile: "next",
    });
    expect([result.selected, result.replayed, result.notReplayed]).toEqual([100, 100, 0]);
    expect(result.divergence).toEqual(EXPECTED_DIVERGENCE);
    // the provider's own requests passed the block, one per model call; nothing else reached anything
    expect(shadowWorld.modelCalls).toBeGreaterThan(calls);
    expect(model.hits()).toBeGreaterThanOrEqual(shadowWorld.modelCalls - calls);
    expect(webhook.hits()).toBe(0);
    expect(socket.hits()).toBe(0);
    // no tool, action or knowledge base of production ran: every answer came from the cassettes
    expect(productionEffects).toEqual(effects);
    expect(JSON.parse(readFileSync(join(world.dir, "shadow.json"), "utf8"))).toEqual(result);
  });

  it("says where each replay left its frozen world, and which pause it opened or skipped — names only", () => {
    const result = reportOf(plainCall);

    const where = (kind: ShadowDivergenceKind) =>
      result.replays
        .filter((replay) => replay.kind === kind)
        .map((replay) => replay.boundary ?? replay.pauseTarget ?? replay.candidate.errorCode);
    expect(
      new Set(where(ShadowDivergenceKind.DivergedBoundary).map((miss) => JSON.stringify(miss))),
    ).toEqual(
      new Set([
        JSON.stringify({ boundary: "tool", name: "shadow-lookup-tool" }),
        JSON.stringify({ boundary: "network", name: "fetch" }),
        JSON.stringify({ boundary: "network", name: "net.connect" }),
      ]),
    );
    expect(new Set(where(ShadowDivergenceKind.NewPause))).toEqual(
      new Set(["shadow-refund-tool-approval"]),
    );
    expect(new Set(where(ShadowDivergenceKind.MissingPause))).toEqual(
      new Set(["shadow-refund-tool-approval"]),
    );
    expect(new Set(where(ShadowDivergenceKind.NewError))).toEqual(new Set(["step.agent"]));
    expect(result.byStart).toEqual([
      expect.objectContaining({ key: "shadow-desk-workflow-start", replays: 100, diverged: 32 }),
    ]);
  });

  it("keeps every PII surrogate consistent across the input, the knowledge base and the thread, and prints none", () => {
    const text = plainCall.stdout + plainCall.stderr;

    // a lookup carries the input's address and the handbook's contact: it matched only if both surrogates agree with
    // the cassette's, and a follow-up turn found its order in the thread written before it
    const matched = reportOf(plainCall).replays.filter(
      (replay) => replay.kind === ShadowDivergenceKind.Matched,
    );
    expect(matched.filter((replay) => replay.served >= 3)).toHaveLength(59 + 8);
    expect(text).not.toMatch(/@example\.com/u);
    expect(text).not.toMatch(/<email:[0-9a-f]+>/u);
    expect(text).not.toMatch(/case:|order 7|shipped/u);
  });
});

describe("#1477 AC2: eval shadow-replay", () => {
  it("skips compacted records, enforces SpendMeter cap (exit 8) & requires cap", async () => {
    const all = reportOf(plainCall);
    expect(all.skipped).toEqual({ compacted: 1, running: 1, unknownStart: 0, interrupted: 1 });

    const uncapped = await run(["--records", world.file, "--json"]);
    expect(uncapped.code).toBe(2);
    expect(envelope(uncapped).error).toMatchObject({ code: "usage.missing-option" });

    const capped = await run(["--records", world.file, "--max-tokens", "5000", "--json"]);
    expect(capped.code).toBe(8);
    expect(envelope(capped).error).toMatchObject({ code: "eval.budget-exceeded" });
    const cut = envelope(capped).result as ShadowReport;
    expect(cut.replayed).toBeLessThan(cut.selected);
    expect(cut.replayed + cut.notReplayed).toBe(cut.selected);
    expect(cut.budget).toMatchObject({ maxTokens: 5000, exceeded: "tokens" });
  });

  it("reads the live history read-only: a sample of it replayed, not one row written to production", async () => {
    const before = await productionHistory();

    const call = await run(["--tenant", "acme", "--sample", "0.2", "--max-spend", "10", "--json"]);

    expect(call.code).toBe(0);
    const result = reportOf(call);
    expect(result.selected).toBeGreaterThan(0);
    expect(result.selected).toBeLessThan(60);
    expect(await productionHistory()).toBe(before);
  });

  it("replays with --concurrency 4 to the same kinds: each replay answers for its own world", async () => {
    const records = recordsOf(EVERY_KIND, "every-kind.jsonl");
    const result = reportOf(
      await run(["--records", records, "--concurrency", "4", "--max-spend", "10", "--json"]),
    );

    const matched = EXPECTED_DIVERGENCE.matched - 49;
    expect(result.divergence).toEqual({ ...EXPECTED_DIVERGENCE, matched });
  });

  it("refuses a sample out of range and a profile that is none before anything is replayed", async () => {
    const calls = shadowWorld.modelCalls;

    const sample = await run([
      "--records",
      world.file,
      "--sample",
      "2",
      "--max-spend",
      "1",
      "--json",
    ]);
    const profile = await agboss(
      [
        ...SHADOW.slice(0, 4),
        "--profile",
        "nope",
        "--records",
        world.file,
        "--max-spend",
        "1",
        "--json",
      ],
      world.dir,
      productionEnv(world.dir),
    );

    expect([sample.code, profile.code]).toEqual([2, 2]);
    expect(envelope(sample).error).toMatchObject({ code: "usage.option-value" });
    expect(shadowWorld.modelCalls).toBe(calls);
  });
});

describe("#726: eval shadow-replay --judges", () => {
  it("rates the suites' judges on production's output against the candidate's, charging their calls to the cap", async () => {
    const args = ["--records", recordsOf(JUDGED, "judged.jsonl"), "--max-spend", "10", "--json"];
    const plain = reportOf(await run(args));
    const call = await run([...args, "--judges"]);
    const report = reportOf(call);

    expect(call.code).toBe(0);
    expect("judges" in plain).toBe(false);
    // judged on both sides: 5 normal, 8 turns of the threads, 5 refunds; the error did not finish on a side, and the hand-over
    // is a finish the judges do not judge
    const judged = 5 + 8 + 5;
    const replays = judged + 1 + 1;
    expect([plain.replayed, report.replayed]).toEqual([replays, replays]);
    expect(report.judges).toEqual([
      {
        judge: "shadow-answered-judge",
        judged,
        keptPassed: judged,
        candidatePassed: judged,
        keptPassRate: 1,
        candidatePassRate: 1,
        delta: 0,
        noVerdict: replays - judged,
      },
      {
        judge: "shadow-broken-judge",
        judged: 0,
        keptPassed: 0,
        candidatePassed: 0,
        keptPassRate: null,
        candidatePassRate: null,
        delta: null,
        noVerdict: replays,
      },
      {
        judge: "shadow-refunded-judge",
        judged,
        keptPassed: 5,
        candidatePassed: 0,
        keptPassRate: 5 / judged,
        candidatePassRate: 0,
        delta: -5 / judged,
        noVerdict: replays - judged,
      },
    ]);
    // every replay is as it was; the judges' model calls are what the cap counted more
    expect(report.divergence).toEqual(plain.divergence);
    expect(report.budget.spentUsd).toBeGreaterThan(plain.budget.spentUsd);
  });
});
