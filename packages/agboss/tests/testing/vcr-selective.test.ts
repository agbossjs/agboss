/**
 * #1622 AC1–AC3: selective VCR. `VcrMode.UpdateMissing` replays what is recorded, keeps what a run does
 * not visit and records only the missing; `targets` / `AGBOSS_VCR_TARGETS` record named components anew
 * whatever their hashes; and a cassette's file is written in a canonical order, so branches that finish in
 * another order change no byte of it while matching stays by request.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import {
  callTool,
  replyWith,
  routeTo,
  StaleCassetteError,
  step,
  TestConcurrency,
  TestSetupError,
  testWith,
  VcrMode,
  VCR_TARGETS_VARIABLE,
} from "../../src/testing/index.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { Cassette } from "../../src/testing/vcr-cassette.js";
import { canonicalOrderOf } from "../../src/testing/vcr-file.js";
import { cassetteHashesOf, type CassetteHashes } from "../../src/testing/vcr-hashes.js";
import { isRecording } from "../../src/testing/vcr-recording.js";
import { cassetteFileOf, vcrGatewayOverProviders, vcrModeOf } from "../../src/testing/vcr.js";
import { targetNamesOf, vcrTargetsOf } from "../../src/testing/vcr-targets.js";
import { execute } from "../helpers/flow.js";
import {
  ChatStart,
  DeskApplication,
  OrderStatus,
  Reply,
  Support,
  Writer,
} from "./fixtures/desk.workflow.js";
import {
  AlphaAgent,
  BetaAgent,
  NoteDto,
  NotesFinish,
  PanelStart,
  TaskAgent,
  TasksStart,
  VcrPanelApplication,
} from "./fixtures/vcr-panel.workflow.js";
import { recordRun, type Opener } from "./fixtures/vcr-panel-recording.js";
import type { ScriptBook } from "../../src/testing/script-book.js";

interface Stored {
  kind: string;
  key: string;
  request: string;
  component?: string;
  promptHash?: string;
  requestSummary?: unknown;
  reply?: { content: unknown };
}

const read = (file: string): { version: number; interactions: Stored[] } =>
  JSON.parse(readFileSync(file, "utf8")) as { version: number; interactions: Stored[] };

const identity = (failure: Error): Error => failure;
const dir = mkdtempSync(join(tmpdir(), "vcr-selective-"));
const DESK = { application: DeskApplication, start: ChatStart };
const ask = (text: string) => ({ ...DESK, input: { text } });

/** The desk answering a question: the router picks the support agent, which looks the order up. */
const scriptDesk =
  (answer: string) =>
  (book: ScriptBook): void => {
    book.scriptOf("router:main-router").thenReturnAlways(routeTo(Support));
    book
      .scriptOf("agent:support-agent")
      .thenReturn(callTool(OrderStatus, { orderId: "42" }), replyWith(answer));
  };

const hashesOfDesk = async (): Promise<CassetteHashes> =>
  cassetteHashesOf((await applicationOf(DeskApplication)).workflows);

const updating: Opener = (file, hashes) => Cassette.updatingMissing(file, hashes, identity);
const targeting =
  (...names: string[]): Opener =>
  (file, hashes) =>
    Cassette.recordingStale(file, hashes, identity, new Set(names));

const updatingFile = cassetteFileOf({ cassetteName: "update-missing-replay", dir });
const replayUpdating = testWith(DeskApplication, {
  vcr: { cassetteName: "update-missing-replay", dir, mode: VcrMode.UpdateMissing },
});
const replayPanel = testWith(VcrPanelApplication, {
  vcr: { cassetteName: "panel-replay", dir, mode: VcrMode.Replay },
  concurrency: TestConcurrency.inOrder([step(BetaAgent), step(AlphaAgent)]),
});

beforeAll(async () => {
  await recordRun(ask("Where is order 42?"), updatingFile, scriptDesk("Shipped."));
  await recordRun(
    { application: VcrPanelApplication, start: PanelStart, input: { text: "go" } },
    cassetteFileOf({ cassetteName: "panel-replay", dir }),
    (book) => {
      book.scriptOf("agent:alpha-agent").thenReturnAlways(replyWith(NoteDto, { text: "alpha" }));
      book.scriptOf("agent:beta-agent").thenReturnAlways(replyWith(NoteDto, { text: "beta" }));
    },
  );
});

// A test app that updates a cassette records, and a CI run refuses that unless it opts in (#839): the
// testWith fixtures below run as under CI's opt-in, the CI guards themselves are asserted by their own tests.
const allowRecording = (): void => {
  vi.stubEnv("AGBOSS_VCR_RECORD_IN_CI", "1");
};
beforeAll(allowRecording);
afterEach(() => {
  vi.unstubAllEnvs();
  allowRecording();
});
afterAll(() => {
  vi.unstubAllEnvs();
});

describe("AC1: update-missing records only missing calls and guards CI", () => {
  it("AC1: replays the recorded calls with no model call, records a new request only and keeps the rest of a shared cassette", async () => {
    const file = join(dir, "update-missing-shared.cassette.json");
    const first = await recordRun(ask("Where is order 42?"), file, scriptDesk("Shipped."));
    expect(first.recorded).toBeGreaterThan(0);
    const before = read(file).interactions;

    // another test of the same cassette asks something new: only what it needs is recorded
    const second = await recordRun(ask("Where is order 43?"), file, scriptDesk("Delayed."), {
      open: updating,
    });
    const afterSecond = read(file).interactions;

    expect(second.recorded).toBeGreaterThan(0);
    // everything of the first test is still there, byte for byte
    for (const interaction of before) expect(afterSecond).toContainEqual(interaction);
    expect(afterSecond.length).toBe(before.length + second.recorded);

    // the first test again, over the file both left: nothing is recorded, the file is unchanged
    const bytes = readFileSync(file, "utf8");
    const again = await recordRun(ask("Where is order 42?"), file, scriptDesk("never used"), {
      open: updating,
    });
    expect(again.recorded).toBe(0);
    expect(again.output).toFinishWith(Reply, { text: "Shipped." });
    expect(readFileSync(file, "utf8")).toBe(bytes);
  });

  it("AC1: a run that visits one test's calls leaves the other tests' recordings in the file (vitest -t)", async () => {
    const file = join(dir, "update-missing-t.cassette.json");
    await recordRun(ask("Where is order 42?"), file, scriptDesk("Shipped."));
    await recordRun(ask("Where is order 43?"), file, scriptDesk("Delayed."), { open: updating });
    const both = read(file).interactions;

    const only = await recordRun(ask("Where is order 43?"), file, scriptDesk("x"), {
      open: updating,
    });

    expect(only.recorded).toBe(0);
    expect(read(file).interactions).toEqual(both);
  });

  it("AC1: a cassette that does not exist yet is recorded whole", async () => {
    const file = join(dir, "update-missing-new.cassette.json");

    const run = await recordRun(ask("Where is order 42?"), file, scriptDesk("Shipped."), {
      open: updating,
    });

    expect(run.recorded).toBeGreaterThan(0);
    expect(read(file).interactions).toHaveLength(run.recorded);
  });

  it("AC1: a stale component is refused, unless it is a target — then its recordings are replaced", async () => {
    const file = join(dir, "update-missing-stale.cassette.json");
    await recordRun(ask("Where is order 42?"), file, scriptDesk("Shipped."));
    const content = read(file);
    writeFileSync(
      file,
      JSON.stringify({
        ...content,
        interactions: content.interactions.map((i) =>
          i.key === "agent:support-agent" ? { ...i, promptHash: "0000000000000000" } : i,
        ),
      }),
    );
    const hashes = await hashesOfDesk();
    const opened = Cassette.updatingMissing(file, hashes, identity);

    // not recorded over what its other recordings say: the take refuses it
    expect(opened.records("agent:support-agent", "any")).toBe(false);
    expect(() => opened.chat("agent:support-agent", "any")).toThrow(StaleCassetteError);
    // a component that did not change still records what is new
    expect(opened.records("router:main-router", "a request nothing recorded")).toBe(true);

    const targeted = await recordRun(ask("Where is order 42?"), file, scriptDesk("On its way."), {
      open: (at, each) => Cassette.updatingMissing(at, each, identity, new Set(["support-agent"])),
    });

    expect(targeted.recorded).toBe(2);
    const fresh = read(file).interactions.filter((i) => i.key === "agent:support-agent");
    expect(fresh).toHaveLength(2);
    expect(fresh.every((i) => i.promptHash === hashes.of(i.key).promptHash)).toBe(true);
  });

  replayUpdating(
    "AC1: update-missing replays a complete cassette through testWith with no model call",
    async ({ app }) => {
      const bytes = readFileSync(updatingFile, "utf8");

      const result = await execute(app, ChatStart, { text: "Where is order 42?" });

      expect(result).toFinishWith(Reply, { text: "Shipped." });
      expect(readFileSync(updatingFile, "utf8")).toBe(bytes);
    },
  );

  it("AC1: a test app that updates or targets under CI is refused before it is built, unless the run opts in", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("AGBOSS_VCR_RECORD_IN_CI", "");
    const updating = { cassetteName: "update-missing-replay", dir, mode: VcrMode.UpdateMissing };
    const targeting = { cassetteName: "update-missing-replay", dir, targets: [Support] };

    await expect(TestEnvironment.of(DeskApplication, { vcr: updating })).rejects.toThrow(
      /^\[vcr\.record-in-ci\] vcr\.mode update-missing records against real models/u,
    );
    await expect(TestEnvironment.of(DeskApplication, { vcr: targeting })).rejects.toThrow(
      /^\[vcr\.record-in-ci\] vcr\.mode record-stale records against real models/u,
    );
    // the opt-in lets both through: the cassette is read, not written
    vi.stubEnv("AGBOSS_VCR_RECORD_IN_CI", "1");
    const bytes = readFileSync(updatingFile, "utf8");
    const env = await TestEnvironment.of(DeskApplication, { vcr: updating });
    await env.close();
    expect(readFileSync(updatingFile, "utf8")).toBe(bytes);
  });

  it("AC1: it records, so CI refuses it unless the run opts in", () => {
    const named = { cassetteName: "x", mode: VcrMode.UpdateMissing };

    expect(() => vcrModeOf(named, { CI: "true" })).toThrow(
      /^\[vcr\.record-in-ci\] vcr\.mode update-missing records against real models/u,
    );
    expect(() =>
      vcrModeOf({ cassetteName: "x" }, { CI: "true", AGBOSS_VCR_MODE: "update-missing" }),
    ).toThrow(/^\[vcr\.record-in-ci\] AGBOSS_VCR_MODE=update-missing records against real models/u);
    expect(vcrModeOf(named, { CI: "true", AGBOSS_VCR_RECORD_IN_CI: "1" })).toBe(
      VcrMode.UpdateMissing,
    );
    expect(vcrModeOf({ cassetteName: "x" }, { AGBOSS_VCR_MODE: "update-missing" })).toBe(
      VcrMode.UpdateMissing,
    );
    // it calls real models: the network opens the providers' hosts, as for any recording
    expect(isRecording(VcrMode.UpdateMissing, "nothing.cassette.json")).toBe(true);
    expect(() => vcrModeOf({ cassetteName: "x" }, { AGBOSS_VCR_MODE: "nope" })).toThrow(
      "one of record, replay, auto, record-stale, update-missing",
    );
  });
});

describe("AC2: targets re-record only the named components", () => {
  it("AC2: the targeted agent is recorded anew although its hashes did not change; the router replays", async () => {
    const file = join(dir, "targets.cassette.json");
    await recordRun(ask("Where is order 42?"), file, scriptDesk("Shipped."));
    const before = read(file).interactions;
    const routerBefore = before.filter((i) => i.key === "router:main-router");

    // only the agent is scripted: a router call that did not replay would fail unscripted
    const run = await recordRun(
      ask("Where is order 42?"),
      file,
      (book) => {
        book
          .scriptOf("agent:support-agent")
          .thenReturn(callTool(OrderStatus, { orderId: "42" }), replyWith("On its way."));
      },
      { open: targeting("support-agent") },
    );

    expect(run.output).toFinishWith(Reply, { text: "On its way." });
    expect(run.recorded).toBe(2);
    const after = read(file).interactions;
    expect(after.filter((i) => i.key === "router:main-router")).toEqual(routerBefore);
    expect(after.filter((i) => i.key === "agent:support-agent")).not.toEqual(
      before.filter((i) => i.key === "agent:support-agent"),
    );
    expect(JSON.stringify(after)).toContain("On its way.");
    expect(JSON.stringify(after)).not.toContain("Shipped.");
  });

  it("AC2: a target takes its components by class or name, from the config and from AGBOSS_VCR_TARGETS, each once", () => {
    const config = { cassetteName: "x", targets: [Support, "writer-agent"] };

    expect(targetNamesOf(config, {})).toEqual(["support-agent", "writer-agent"]);
    expect(
      targetNamesOf(config, { [VCR_TARGETS_VARIABLE]: " support-agent, main-router ,,router-two" }),
    ).toEqual(["support-agent", "writer-agent", "main-router", "router-two"]);
    expect(targetNamesOf({ cassetteName: "x" }, { [VCR_TARGETS_VARIABLE]: "" })).toEqual([]);
    expect(Writer.name).toBe("Writer");
  });

  it("AC2: targets narrow a recording: replay and auto become record-stale, update-missing stays", () => {
    const base = { cassetteName: "targets-mode", dir };

    expect(vcrModeOf({ ...base, mode: VcrMode.Replay, targets: [Support] }, {})).toBe(
      VcrMode.RecordStale,
    );
    expect(vcrModeOf({ ...base, targets: ["support-agent"] }, {})).toBe(VcrMode.RecordStale);
    expect(vcrModeOf({ ...base, mode: VcrMode.Record, targets: ["support-agent"] }, {})).toBe(
      VcrMode.RecordStale,
    );
    expect(vcrModeOf(base, { [VCR_TARGETS_VARIABLE]: "support-agent" })).toBe(VcrMode.RecordStale);
    expect(
      vcrModeOf(base, {
        [VCR_TARGETS_VARIABLE]: "support-agent",
        AGBOSS_VCR_MODE: "update-missing",
      }),
    ).toBe(VcrMode.UpdateMissing);
    // no target: nothing changes
    expect(vcrModeOf({ ...base, mode: VcrMode.Replay }, { [VCR_TARGETS_VARIABLE]: " , " })).toBe(
      VcrMode.Replay,
    );
  });

  it("AC2: AGBOSS_VCR_MODE=replay with targets contradicts itself", () => {
    expect(() =>
      vcrModeOf(
        { cassetteName: "x" },
        { AGBOSS_VCR_MODE: "replay", [VCR_TARGETS_VARIABLE]: "support-agent" },
      ),
    ).toThrow(/^\[vcr\.targets-with-replay\] AGBOSS_VCR_MODE=replay replays every call/u);
  });

  it("AC2: under CI targets are refused like any recording, unless the run opts in", () => {
    const env = { CI: "true", [VCR_TARGETS_VARIABLE]: "support-agent" };

    expect(() => vcrModeOf({ cassetteName: "x" }, env)).toThrow(/^\[vcr\.record-in-ci\]/u);
    expect(() => vcrModeOf({ cassetteName: "x", targets: [Support] }, { CI: "true" })).toThrow(
      /^\[vcr\.record-in-ci\]/u,
    );
    expect(vcrModeOf({ cassetteName: "x" }, { ...env, AGBOSS_VCR_RECORD_IN_CI: "1" })).toBe(
      VcrMode.RecordStale,
    );
  });

  it("AC2: an unknown target fails upfront naming the known components", async () => {
    const hashes = await hashesOfDesk();
    const config = { cassetteName: "x", targets: ["support-agent", "no-such-agent"] };

    expect(() => vcrTargetsOf(config, {}, hashes)).toThrow(TestSetupError);
    expect(() => vcrTargetsOf(config, {}, hashes)).toThrow(
      /^\[vcr\.unknown-target\] unknown VCR target "no-such-agent" — known model components: .*main-router.*support-agent/u,
    );
    expect(() =>
      vcrTargetsOf(
        { cassetteName: "x" },
        { [VCR_TARGETS_VARIABLE]: "a-one,support-agent,a-two" },
        hashes,
      ),
    ).toThrow(/unknown VCR target "a-one", "a-two" —/u);
    expect([...vcrTargetsOf({ cassetteName: "x", targets: [Support] }, {}, hashes)]).toEqual([
      "support-agent",
    ]);
    const { workflows } = await applicationOf(DeskApplication);
    expect(() =>
      vcrGatewayOverProviders(
        workflows,
        { cassetteName: "x", dir, targets: ["nope"] },
        {},
        identity,
      ),
    ).toThrow("[vcr.unknown-target]");
  });

  it("AC2: targets leave the other recordings in the file and replay them with no model call", async () => {
    const file = join(dir, "targets-replay.cassette.json");
    await recordRun(ask("Where is order 42?"), file, scriptDesk("Shipped."));
    const hashes = await hashesOfDesk();
    const opened = Cassette.recordingStale(file, hashes, identity, new Set(["support-agent"]));
    const router = read(file).interactions.find((i) => i.key === "router:main-router");

    expect(opened.records("router:main-router", router?.request ?? "")).toBe(false);
    expect(opened.records("agent:support-agent", "whatever")).toBe(true);
  });
});

const PANEL = { application: VcrPanelApplication, start: PanelStart, input: { text: "go" } };
const TASKS = {
  application: VcrPanelApplication,
  start: TasksStart,
  input: [{ name: "one" }, { name: "two" }, { name: "three" }, { name: "two" }],
};

const scriptPanel = (book: ScriptBook): void => {
  book.scriptOf("agent:alpha-agent").thenReturnAlways(replyWith(NoteDto, { text: "alpha" }));
  book.scriptOf("agent:beta-agent").thenReturnAlways(replyWith(NoteDto, { text: "beta" }));
};

const scriptTasks = (book: ScriptBook): void => {
  book.scriptOf("agent:task-agent").respondWith((request) => {
    const name = /\b(one|two|three)\b/u.exec(JSON.stringify(request.input))?.[1] ?? "?";
    return replyWith(NoteDto, { text: `did ${name}` });
  });
};

const SCHEDULES: readonly (readonly [string, TestConcurrency])[] = [
  ["sequential", TestConcurrency.Sequential],
  ["real", TestConcurrency.Real],
  ["the first branch last", TestConcurrency.inOrder([step(BetaAgent), step(AlphaAgent)])],
];

describe("AC3: parallel branches match in any order and the file is canonical", () => {
  it("AC3: .inParallel records the same bytes whatever order its branches finish in, and replays in each", async () => {
    const files = await Promise.all(
      SCHEDULES.map(async ([name, concurrency]) => {
        const file = join(dir, `panel-${name.replaceAll(" ", "-")}.cassette.json`);
        const run = await recordRun(PANEL, file, scriptPanel, { concurrency });
        expect(run.output).toFinishWith(NotesFinish, { text: "alpha; beta" });
        return readFileSync(file, "utf8");
      }),
    );

    expect(new Set(files).size).toBe(1);
    const keys = read(join(dir, "panel-sequential.cassette.json")).interactions.map((i) => i.key);
    expect(keys).toEqual([...keys].sort());
    for (const [name, concurrency] of SCHEDULES) {
      const cassetteName = `panel-${name.replaceAll(" ", "-")}`;
      const replayed = await recordRun(
        PANEL,
        join(dir, `${cassetteName}.cassette.json`),
        () => undefined,
        {
          concurrency,
          open: (file, hashes) => Cassette.replaying(file, hashes, identity),
        },
      );
      expect(replayed.recorded).toBe(0);
      expect(replayed.output).toFinishWith(NotesFinish, { text: "alpha; beta" });
    }
  });

  it("AC3: .forEachItem — the same agent on distinct and on equal inputs — records the same bytes in every order", async () => {
    const orders = [
      ["sequential", TestConcurrency.Sequential],
      ["real", TestConcurrency.Real],
      [
        "reversed",
        TestConcurrency.inOrder([
          step(TaskAgent, { task: { name: "three" } }),
          step(TaskAgent, { task: { name: "one" } }),
        ]),
      ],
    ] as const;
    const written: string[] = [];
    for (const [name, concurrency] of orders) {
      const file = join(dir, `tasks-${name}.cassette.json`);
      const run = await recordRun(TASKS, file, scriptTasks, { concurrency });
      expect(run.output).toFinishWith(NotesFinish, {
        text: "did one; did two; did three; did two",
      });
      written.push(readFileSync(file, "utf8"));
    }

    expect(new Set(written).size).toBe(1);
    // the two calls with equal input are two recordings, kept in order
    const chats = read(join(dir, "tasks-sequential.cassette.json")).interactions;
    expect(chats).toHaveLength(4);
    expect(new Set(chats.map((i) => i.request)).size).toBe(3);
    const replayed = await recordRun(
      TASKS,
      join(dir, "tasks-real.cassette.json"),
      () => undefined,
      {
        concurrency: orders[2][1],
        open: (file, hashes) => Cassette.replaying(file, hashes, identity),
      },
    );
    expect(replayed.recorded).toBe(0);
  });

  replayPanel(
    "AC3: a panel recorded in one order replays through testWith with its branches finishing in another",
    async ({ app }) => {
      const result = await execute(app, PanelStart, { text: "go" });

      expect(result).toFinishWith(NotesFinish, { text: "alpha; beta" });
    },
  );

  it("AC3: equal requests keep the order they arrived in, the rest are sorted by key, kind and request", () => {
    const chat = (
      key: string,
      request: string,
      text: string,
    ): Parameters<typeof canonicalOrderOf>[0][number] => ({
      kind: "chat",
      key,
      request,
      reply: { content: text },
    });
    const decision = (
      key: string,
      request: string,
    ): Parameters<typeof canonicalOrderOf>[0][number] => ({
      kind: "decision",
      key,
      request,
      outcome: { kind: "failed", reason: "x" },
    });

    const sorted = canonicalOrderOf([
      chat("agent:b", "r2", "late"),
      chat("agent:b", "r1", "second of r1"),
      decision("agent:b", "r1"),
      chat("agent:a", "r9", "a"),
      chat("agent:b", "r1", "third of r1"),
    ]);

    expect(sorted.map((i) => `${i.key} ${i.kind} ${i.request}`)).toEqual([
      "agent:a chat r9",
      "agent:b chat r1",
      "agent:b chat r1",
      "agent:b chat r2",
      "agent:b decision r1",
    ]);
    expect(
      sorted
        .filter((i) => i.request === "r1" && i.kind === "chat")
        .map((i) => (i as { reply: { content: string } }).reply.content),
    ).toEqual(["second of r1", "third of r1"]);
  });
});
