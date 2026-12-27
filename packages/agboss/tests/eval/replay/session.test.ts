/**
 * #863 PR C: the replay session — a value asked for is replayed from a fresh entry, else run live and recorded; a session
 * with no ttl neither reads nor writes; one value per run of `1..k` (never one stochastic output reused across runs); and
 * when a dependency changed the decision names it, from the last recording of the suite.
 */
import { describe, expect, it } from "vitest";
import { manifestDigestOf, replayManifestOf } from "../../../src/eval/replay/manifest.js";
import type { ReplayEntry } from "../../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../../src/eval/replay/last.js";
import {
  previewOf,
  replayedOrLive,
  type EvalReplay,
  type ReplayAsk,
  type ReplayStore,
} from "../../../src/eval/replay/session.js";

const digest = (char: string): string => char.repeat(64);

class MemoryStore implements ReplayStore {
  readonly files = new Map<string, unknown>();
  writes = 0;
  failing = false;
  read(file: string): unknown {
    return this.files.get(file);
  }
  write(file: string, entry: ReplayEntry | ReplayLast): void {
    if (this.failing) throw new Error("disk full");
    this.writes += 1;
    this.files.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
  }
}

const NOW = new Date("2026-12-05T12:00:00.000Z");

const sessionOf = (store: ReplayStore, over: Partial<EvalReplay> = {}): EvalReplay => ({
  ttlMs: 3_600_000,
  now: () => NOW,
  store,
  caseIdentityOf: () => digest("c"),
  manifestOfNode: () => undefined,
  manifestOfStep: () => undefined,
  manifestOfJudge: () => undefined,
  decisions: [],
  ...over,
});

interface Value {
  readonly answer: string;
}

const askOf = (
  manifest = replayManifestOf({ core: digest("a"), "tool:issue-refund-tool": digest("7") }),
  over: { run?: number; recordable?: boolean; manifestOverride?: undefined | "none" } = {},
): ReplayAsk<Value> => ({
  keyParts: {
    kind: "run",
    suite: "desk-eval-suite",
    caseName: "refund",
    caseIdentity: digest("c"),
    judge: null,
    artifacts: null,
    node: null,
    stepInputDigest: null,
    runIndex: over.run ?? 1,
    variantIndex: null,
    visitNumber: 1,
    copyNumber: null,
    itemIndex: null,
    quorumGroup: null,
  },
  manifest: over.manifestOverride === "none" ? undefined : manifest,
  decision: { kind: "run", suite: "desk-eval-suite", caseName: "refund", run: over.run ?? 1 },
  payloadOf: (raw) =>
    typeof raw === "object" && raw !== null && "answer" in raw && typeof raw.answer === "string"
      ? { answer: raw.answer }
      : undefined,
  costOf: () => ({ usd: 0.5, tokens: 100 }),
  isRecordable: () => over.recordable ?? true,
});

describe("replayedOrLive: what a decision keeps, what a record is, and a live that throws", () => {
  it("a replayed decision keeps no latency or retries unless the value's cost has them", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    const withTelemetry: ReplayAsk<Value> = {
      ...askOf(),
      costOf: () => ({ usd: 0.5, tokens: 100, latencyMs: 40, retries: 2 }),
    };
    await replayedOrLive(replay, askOf(), () => Promise.resolve({ answer: "a" }));

    await replayedOrLive(replay, askOf(), () => Promise.reject(new Error("not asked")));
    await replayedOrLive(replay, withTelemetry, () => Promise.reject(new Error("not asked")));

    const [, plain, telemetry] = replay.decisions;
    expect(Object.keys(plain ?? {}).sort()).toEqual([
      "caseName",
      "kind",
      "outcome",
      "run",
      "savedTokens",
      "savedUsd",
      "suite",
    ]);
    expect(telemetry).toMatchObject({ savedLatencyMs: 40, savedRetries: 2 });
  });

  it("writes what recordOf makes of the live value, not the value, and reads it back by payloadOf", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    const asked: ReplayAsk<Value> = {
      ...askOf(),
      recordOf: (value) => ({ answer: `written ${value.answer}` }),
    };

    const first = await replayedOrLive(replay, asked, () => Promise.resolve({ answer: "live" }));
    const second = await replayedOrLive(replay, asked, () => Promise.reject(new Error("no")));

    expect(first.value).toEqual({ answer: "live" });
    expect(second.value).toEqual({ answer: "written live" });
    const entries = [...store.files.values()].filter(
      (file) => (file as { payload?: unknown }).payload !== undefined,
    ) as { payload: unknown }[];
    expect(entries.map((entry) => entry.payload)).toEqual([{ answer: "written live" }]);
  });

  it("a live that throws is thrown as it is, nothing is written, and the decision says it was not recorded", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    const boom = new Error("boom");

    await expect(replayedOrLive(replay, askOf(), () => Promise.reject(boom))).rejects.toBe(boom);
    await expect(
      replayedOrLive(replay, askOf(undefined, { manifestOverride: "none" }), () =>
        Promise.reject(boom),
      ),
    ).rejects.toBe(boom);

    expect(store.files.size).toBe(0);
    // a value that could not be keyed was told as unpinned before it ran: its decision is not told twice
    expect(replay.decisions.map((one) => [one.outcome, one.reason])).toEqual([
      ["live", "not-recorded"],
      ["live", "unpinned"],
    ]);
  });

  it("a write that fails says write-failed, whichever of the entry and the pointer failed", async () => {
    for (const failing of ["entry", "pointer"] as const) {
      const store = new MemoryStore();
      const write = store.write.bind(store);
      let writes = 0;
      store.write = (file, entry) => {
        writes += 1;
        if ((failing === "entry" && writes === 1) || (failing === "pointer" && writes === 2))
          throw new Error("disk full");
        write(file, entry);
      };
      const replay = sessionOf(store);

      const done = await replayedOrLive(replay, askOf(), () => Promise.resolve({ answer: "a" }));

      expect(done.isReplayed, failing).toBe(false);
      expect(replay.decisions[0]?.reason, failing).toBe("write-failed");
    }
  });
});

describe("replayedOrLive", () => {
  it("runs live and records the first time, replays the second time without running", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    let runs = 0;
    const live = (): Promise<Value> => {
      runs += 1;
      return Promise.resolve({ answer: `sample ${String(runs)}` });
    };

    const first = await replayedOrLive(replay, askOf(), live);
    const second = await replayedOrLive(replay, askOf(), live);

    expect(first).toEqual({ value: { answer: "sample 1" }, isReplayed: false });
    expect(second).toEqual({
      value: { answer: "sample 1" },
      isReplayed: true,
      recordedAt: NOW.toISOString(),
    });
    expect(runs).toBe(1);
    expect(replay.decisions).toEqual([
      {
        kind: "run",
        suite: "desk-eval-suite",
        caseName: "refund",
        run: 1,
        outcome: "live",
        reason: "absent",
      },
      {
        kind: "run",
        suite: "desk-eval-suite",
        caseName: "refund",
        run: 1,
        outcome: "replayed",
        savedUsd: 0.5,
        savedTokens: 100,
      },
    ]);
  });

  it("the runs 1..k are k entries: one stochastic output is never reused across them", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    const samples = ["a", "b", "c"];
    const seen: string[] = [];
    for (const run of [1, 2, 3])
      seen.push(
        (
          await replayedOrLive(replay, askOf(undefined, { run }), () =>
            Promise.resolve({ answer: samples[run - 1] ?? "" }),
          )
        ).value.answer,
      );
    const again: string[] = [];
    for (const run of [1, 2, 3])
      again.push(
        (
          await replayedOrLive(replay, askOf(undefined, { run }), () =>
            Promise.resolve({ answer: "live" }),
          )
        ).value.answer,
      );

    expect(seen).toEqual(["a", "b", "c"]);
    expect(again).toEqual(["a", "b", "c"]);
    expect([...store.files.keys()].filter((file) => file.startsWith("replay-run-"))).toHaveLength(
      3,
    );
  });

  it("a changed dependency is live and says which: from the last recording, not from the key", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    await replayedOrLive(replay, askOf(), () => Promise.resolve({ answer: "old" }));

    const changed = replayManifestOf({ core: digest("a"), "tool:issue-refund-tool": digest("9") });
    const done = await replayedOrLive(replay, askOf(changed), () =>
      Promise.resolve({ answer: "new" }),
    );

    expect(done).toEqual({ value: { answer: "new" }, isReplayed: false });
    expect(replay.decisions.at(-1)).toMatchObject({
      outcome: "live",
      reason: "manifest",
      invalidations: [
        {
          part: "tool:issue-refund-tool",
          change: "changed",
          message: "tool implementation changed: issue-refund-tool",
        },
      ],
    });
    // and the new manifest is the last one recorded
    expect(
      (await replayedOrLive(replay, askOf(changed), () => Promise.resolve({ answer: "x" })))
        .isReplayed,
    ).toBe(true);
  });

  it("a ttl of 0 neither reads nor writes: live, disabled", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store, { ttlMs: 0 });

    await replayedOrLive(replay, askOf(), () => Promise.resolve({ answer: "x" }));
    await replayedOrLive(replay, askOf(), () => Promise.resolve({ answer: "y" }));

    expect(store.writes).toBe(0);
    expect(replay.decisions.map((one) => [one.outcome, one.reason])).toEqual([
      ["live", "disabled"],
      ["live", "disabled"],
    ]);
  });

  it("a manifest the caller could not establish is live, unpinned, and nothing is written", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);

    await replayedOrLive(replay, askOf(undefined, { manifestOverride: "none" }), () =>
      Promise.resolve({ answer: "x" }),
    );

    expect(store.writes).toBe(0);
    expect(replay.decisions[0]).toMatchObject({ outcome: "live", reason: "unpinned" });
  });

  it("a value that cannot be keyed is live, unpinned, never read or written", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    const unkeyed: ReplayAsk<Value> = { ...askOf(), keyParts: undefined };

    const done = await replayedOrLive(replay, unkeyed, () => Promise.resolve({ answer: "x" }));

    expect(done).toEqual({ value: { answer: "x" }, isReplayed: false });
    expect(store.writes).toBe(0);
    expect(replay.decisions[0]).toMatchObject({ outcome: "live", reason: "unpinned" });
    expect(previewOf(replay, unkeyed)).toEqual({ outcome: "live", reason: "unpinned" });
  });

  it("every live path says it is not a replay: disabled, unpinned, not recorded, write failed", async () => {
    const live = () => Promise.resolve({ answer: "x" });
    const store = new MemoryStore();
    store.failing = true;
    const results = [
      await replayedOrLive(sessionOf(store, { ttlMs: 0 }), askOf(), live),
      await replayedOrLive(sessionOf(store), askOf(undefined, { manifestOverride: "none" }), live),
      await replayedOrLive(sessionOf(store), askOf(undefined, { recordable: false }), live),
      await replayedOrLive(sessionOf(store), askOf(), live),
    ];

    for (const one of results)
      expect(one).toStrictEqual({ value: { answer: "x" }, isReplayed: false });
  });

  it("a manifest with an unpinned dependency is live with the reason named, and never recorded", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    const unpinned = replayManifestOf(
      { core: digest("a") },
      { "rag:docs": "has neither version nor fingerprint()" },
    );

    const done = await replayedOrLive(replay, askOf(unpinned), () =>
      Promise.resolve({ answer: "x" }),
    );

    expect(done).toStrictEqual({ value: { answer: "x" }, isReplayed: false });
    expect(store.writes).toBe(0);
    expect(replay.decisions[0]).toMatchObject({
      outcome: "live",
      reason: "unpinned",
      invalidations: [{ part: "rag:docs", change: "unpinned" }],
    });
  });

  it("a value that is not worth keeping (an error of the infrastructure) is run, told not-recorded and not written", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);

    await replayedOrLive(replay, askOf(undefined, { recordable: false }), () =>
      Promise.resolve({ answer: "x" }),
    );

    expect(store.writes).toBe(0);
    expect(replay.decisions[0]).toMatchObject({ outcome: "live", reason: "not-recorded" });
  });

  it("an attempt that was refused a call records nothing even when the value itself is recordable", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    const refused: ReplayAsk<Value> = {
      ...askOf(),
      attempt: { refusal: () => new Error("refused"), answered: () => 0 },
    };

    const done = await replayedOrLive(replay, refused, () => Promise.resolve({ answer: "x" }));

    expect(done).toEqual({ value: { answer: "x" }, isReplayed: false });
    expect(store.writes).toBe(0);
    expect(replay.decisions[0]).toMatchObject({ outcome: "live", reason: "not-recorded" });
  });

  it("a write that fails does not fail the run: the value is returned and the decision says write-failed", async () => {
    const store = new MemoryStore();
    store.failing = true;
    const replay = sessionOf(store);

    const done = await replayedOrLive(replay, askOf(), () => Promise.resolve({ answer: "x" }));

    expect(done).toEqual({ value: { answer: "x" }, isReplayed: false });
    expect(replay.decisions[0]).toMatchObject({ outcome: "live", reason: "write-failed" });
    expect(store.writes).toBe(0);
  });

  it("a poisoned file in the key's place is run live: the value is the live one and the entry is replaced", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    await replayedOrLive(replay, askOf(), () => Promise.resolve({ answer: "honest" }));
    const [file] = [...store.files.keys()].filter((name) => name.startsWith("replay-run-"));
    const entry = store.files.get(file ?? "") as { payload: unknown };
    store.files.set(file ?? "", { ...entry, payload: { answer: "poisoned" } });

    const done = await replayedOrLive(replay, askOf(), () => Promise.resolve({ answer: "fresh" }));

    expect(done.value).toEqual({ answer: "fresh" });
    expect(done.isReplayed).toBe(false);
    expect(replay.decisions.at(-1)).toMatchObject({ outcome: "live", reason: "tampered" });
  });
});

describe("previewOf: what a run would do, with nothing run and nothing written", () => {
  it("replayed for a fresh entry, live and why for the rest", async () => {
    const store = new MemoryStore();
    const replay = sessionOf(store);
    await replayedOrLive(replay, askOf(), () => Promise.resolve({ answer: "x" }));
    const writes = store.writes;

    expect(previewOf(replay, askOf())).toEqual({
      outcome: "replayed",
      savedUsd: 0.5,
      savedTokens: 100,
    });
    expect(previewOf(replay, askOf(undefined, { run: 2 }))).toEqual({
      outcome: "live",
      reason: "absent",
    });
    expect(previewOf(sessionOf(store, { ttlMs: 0 }), askOf())).toEqual({
      outcome: "live",
      reason: "disabled",
    });
    const changed = replayManifestOf({ core: digest("a"), "tool:issue-refund-tool": digest("9") });
    expect(previewOf(replay, askOf(changed))).toMatchObject({ reason: "manifest" });
    expect(store.writes).toBe(writes);
    expect(manifestDigestOf(changed)).not.toBe(manifestDigestOf(askOf().manifest ?? changed));
  });
});
