/**
 * #1613 AC4 — the words of `agboss executions watch`: each kind of event as one line (its time, what it says), the options
 * it reads, the refusals it tells by code, and what it passes to the stream it reads.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { styleText } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExecutionTimelineEvent, SequencedExecutionEvent } from "@agboss/core";
import {
  ComponentKind,
  HandOverReason,
  HandOverSite,
  LeaseTakeoverReason,
  ResumeReason,
  SteerOutcome,
  StreamDiscardReason,
} from "@agboss/core";
import { openExecutionStream } from "@agboss/core/internal";
import { SqliteStreamApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/stream.application.js";
import { CliError } from "../../src/cli/errors.js";
import { afterOf, executionWatch, refusedAs, shownOf } from "../../src/executions/watch.js";
import type { CommandContext } from "../../src/cli/context.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { agboss } from "./agboss.js";

const NEWLINE = String.fromCharCode(10);
const passed: Record<string, unknown>[] = [];
const opens: unknown[][] = [];

vi.mock("@agboss/core/internal", async (original) => {
  const module = await original<typeof import("@agboss/core/internal")>();
  return {
    ...module,
    openExecutionStream: async (...args: Parameters<typeof module.openExecutionStream>) => {
      opens.push(args);
      const opened = await module.openExecutionStream(...args);
      return {
        ...opened,
        watchExecution: (id: string, options: Record<string, unknown>) => {
          passed.push(options);
          return opened.watchExecution(id, options);
        },
      };
    },
  };
});

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/stream.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-watch-units-"));
const ENV = { AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db") };
const WATCH = ["executions", "watch", "e4", "--application", APPLICATION] as const;
const STEP = { agent: "desk-agent", visit: 1, branch: "e4", attempt: 1 };
type StepRecord = Extract<ExecutionTimelineEvent, { kind: "step-started" }>["step"];
const RECORD = asFixture<StepRecord>({
  component: { name: "desk-agent", kind: ComponentKind.Agent },
  nodeId: "desk-agent",
  visitNumber: 2,
  copyNumber: 1,
  idempotencyKey: "k1",
  validationAttempts: 0,
});

const view = (event: ExecutionTimelineEvent, second = 7): SequencedExecutionEvent => ({
  sequence: 1,
  at: new Date(Date.UTC(2026, 11, 1, 9, 5, second, 123)).toISOString(),
  tenantId: "acme",
  rootExecutionId: "e4",
  executionId: "e4",
  workflow: "w",
  event,
});

const ALL: readonly [ExecutionTimelineEvent, string][] = [
  [{ kind: "execution-started", start: "desk-start", threadId: "t" }, "started desk-start"],
  [{ kind: "step-started", step: RECORD }, "step desk-agent (visit 2)"],
  [
    { kind: "step-ended", step: RECORD, decision: "billing", durationMs: 250 },
    "step desk-agent ended → billing (250 ms)",
  ],
  [{ kind: "step-ended", step: RECORD, durationMs: 5 }, "step desk-agent ended (5 ms)"],
  [{ kind: "tool-call", step: STEP, tool: "search" }, "tool search"],
  [{ kind: "execution-paused", pendingCount: 2 }, "paused (2 waiting)"],
  [{ kind: "execution-resumed", reason: ResumeReason.Answered }, "resumed (answered)"],
  [
    {
      kind: "lease-takeover",
      leaseExecutionId: "l",
      token: 2,
      holderInstanceId: "pod-b",
      reason: LeaseTakeoverReason.Expired,
    },
    `lease taken over by pod-b (${LeaseTakeoverReason.Expired})`,
  ],
  [
    {
      kind: "step-handed-over",
      step: { nodeId: "n", visitNumber: 1 } as never,
      token: 1,
      holderInstanceId: "pod-a",
      reason: HandOverReason.LeaseLost,
      site: HandOverSite.Step,
    },
    `step handed over (${HandOverReason.LeaseLost})`,
  ],
  [
    { kind: "execution-steered", steerId: "s", outcome: SteerOutcome.Recorded },
    `steered (${SteerOutcome.Recorded})`,
  ],
  [{ kind: "execution-ended", status: "finished" }, "ended: finished"],
  [
    { kind: "execution-ended", status: "failed", errorCode: "pay.declined" },
    "ended: failed (pay.declined)",
  ],
];

describe("the words of the timeline (#1613)", () => {
  it.each(ALL)("%j is one line: its time, then its words", (event, words) => {
    expect(shownOf(view(event))).toStrictEqual({ line: `09:05:07.123 ${words}` });
  });

  it("the streamed text is text, never a line", () => {
    expect(shownOf(view({ kind: "text-delta", step: STEP, delta: "Hi " }))).toStrictEqual({
      text: "Hi ",
    });
  });

  it("a retraction and a trimmed buffer are dim notes", () => {
    expect(
      shownOf(view({ kind: "discarded", step: STEP, reason: StreamDiscardReason.ToolTurn })),
    ).toStrictEqual({ line: styleText("dim", "[retracted]") });
    expect(
      shownOf(
        view({ kind: "cursor-expired", requestedAfterSequence: 3, firstAvailableSequence: 31 }),
      ),
    ).toStrictEqual({ line: styleText("dim", "[trimmed: the stream begins at 31]") });
  });

  it("a kind a person has no use for says nothing", () => {
    expect(
      shownOf(
        view({
          kind: "tool-ended",
          step: RECORD,
          status: "succeeded" as never,
          isResultTruncated: false,
        }),
      ),
    ).toStrictEqual({});
  });
});

describe("--after (#1613)", () => {
  it("is a whole number from 0, or nothing", () => {
    expect(afterOf(undefined)).toBeUndefined();
    expect(afterOf("0")).toBe(0);
    expect(afterOf("42")).toBe(42);
    expect(afterOf("999999999999999")).toBe(999_999_999_999_999);
  });

  it.each(["-1", "1.5", "abc", "", " 5", "5 ", "5\n", "1234567890123456", "0x10", "1e3"])(
    "%j is a usage error that names it",
    (given) => {
      expect(() => afterOf(given)).toThrow(
        new CliError(
          "usage",
          "usage.option-value",
          `option --after needs a whole number from 0, got "${given}" — see agboss help executions watch`,
        ),
      );
      try {
        afterOf(given);
      } catch (error) {
        expect(error).toMatchObject({ kind: "usage", code: "usage.option-value" });
      }
    },
  );
});

describe("a refusal is told by its code (#1613)", () => {
  const coded = (code: unknown, message = "the words"): Error =>
    Object.assign(new Error(message), { code });

  it.each(["execution.erased", "execution.unknown-execution"])(
    "%s is a CliError of its own code",
    (code) => {
      const told = refusedAs(coded(code));

      expect(told).toBeInstanceOf(CliError);
      expect(told).toMatchObject({ kind: "language", code, message: "the words" });
    },
  );

  it("a refusal that is no Error says its code", () => {
    expect(refusedAs({ code: "execution.erased" })).toMatchObject({
      kind: "language",
      code: "execution.erased",
      message: "execution.erased",
    });
  });

  it("any other failure is itself, or an Error of its text", () => {
    const other = coded("store.down");
    expect(refusedAs(other)).toBe(other);
    expect(refusedAs(new Error("plain"))).toMatchObject({ message: "plain" });
    for (const value of [
      "text",
      5,
      null,
      undefined,
      {},
      { code: 5 },
      { code: "execution.erased-not" },
    ]) {
      const told = refusedAs(value);
      expect(told).toBeInstanceOf(Error);
      expect(told).not.toBeInstanceOf(CliError);
    }
    expect(refusedAs("text").message).toBe("text");
    expect(refusedAs({ code: 5 }).message).toBe("[object Object]");
  });

  it("a code that is no text is no refusal", () => {
    expect(refusedAs(coded(["execution.erased"]))).not.toBeInstanceOf(CliError);
  });
});

beforeAll(async () => {
  const opened = await openExecutionStream(SqliteStreamApplication, { processEnv: ENV });
  const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 9, 0, second)).toISOString();
  const eventAt = (index: number) => ({
    at: at(index),
    tenantId: "acme",
    rootExecutionId: "e4",
    executionId: "e4",
    workflow: "w",
    event: { kind: "text-delta" as const, step: STEP, delta: `${String(index)} ` },
  });
  const rows = (kinds: readonly ExecutionTimelineEvent[]) =>
    kinds.map((event, index) => ({
      at: at(index),
      tenantId: "acme",
      rootExecutionId: "e4",
      executionId: "e4",
      workflow: "w",
      event,
    }));
  const tree = { tenantId: "acme", rootExecutionId: "e4", threadId: "t" };
  await opened.streams.appendBatch(
    tree,
    rows([
      { kind: "execution-started", start: "desk-start", threadId: "t" },
      { kind: "text-delta", step: STEP, delta: "one " },
      { kind: "tool-call", step: STEP, tool: "search" },
    ]),
    { maxEventsPerTree: 1000 },
  );
  await opened.streams.appendBatch(
    { ...tree, rootExecutionId: "e5" },
    Array.from({ length: 130 }, (_, index) => ({
      ...eventAt(index),
      rootExecutionId: "e5",
      executionId: "e5",
    })),
    { maxEventsPerTree: 100, isTerminal: true },
  );
  await opened.close();
});

afterAll(() => {
  rmSync(CWD, { recursive: true, force: true });
});

/** The listener `agboss executions watch` adds for Ctrl+C, once it runs. */
const interruptOf = async (before: readonly NodeJS.SignalsListener[]): Promise<() => void> => {
  for (let wait = 0; wait < 200; wait += 1) {
    const found = process.listeners("SIGINT").find((one) => !before.includes(one));
    if (found !== undefined)
      return () => {
        found("SIGINT");
      };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the command listened for no Ctrl+C");
};

describe("agboss executions watch, as a command (#1613)", () => {
  it("a stream that goes on is followed until Ctrl+C, which ends it clean and leaves no listener behind", async () => {
    const before = process.listeners("SIGINT");
    const running = agboss([...WATCH, "--tenant", "acme", "--json"], CWD, ENV);

    (await interruptOf(before))();
    const call = await running;

    expect(call.code).toBe(0);
    const lines = call.stdout.trimEnd().split("\n");
    expect(
      lines.slice(0, 3).map((line) => (JSON.parse(line) as { sequence: number }).sequence),
    ).toEqual([1, 2, 3]);
    expect(JSON.parse(lines.slice(3).join("\n"))).toMatchObject({ result: { events: 3 } });
    expect(process.listeners("SIGINT")).toEqual(before);
  });

  it("--no-follow prints what is buffered and returns, with its own count", async () => {
    passed.length = 0;
    const call = await agboss([...WATCH, "--tenant", "acme", "--no-follow", "--json"], CWD, ENV);

    expect(call.code).toBe(0);
    expect(JSON.parse(call.stdout.trimEnd().split(NEWLINE).slice(3).join(NEWLINE))).toMatchObject({
      result: { events: 3 },
    });
    expect(passed).toHaveLength(1);
    expect(passed[0]).toStrictEqual({
      tenantId: "acme",
      follow: false,
      signal: expect.any(AbortSignal),
    });
  });

  it("with no --tenant and no --after the stream is asked for neither; given, for both", async () => {
    passed.length = 0;
    await agboss([...WATCH, "--no-follow"], CWD, ENV);
    await agboss([...WATCH, "--tenant", "acme", "--after", "1", "--no-follow"], CWD, ENV);

    expect(passed[0]).toStrictEqual({ follow: false, signal: expect.any(AbortSignal) });
    expect(passed[1]).toStrictEqual({
      tenantId: "acme",
      afterSequence: 1,
      follow: false,
      signal: expect.any(AbortSignal),
    });
  });

  it("a cursor the buffer passed prints a dim note, then the buffer", async () => {
    const call = await agboss(
      [
        "executions",
        "watch",
        "e5",
        "--tenant",
        "acme",
        "--after",
        "5",
        "--application",
        APPLICATION,
        "--no-follow",
      ],
      CWD,
      ENV,
    );

    expect(
      call.stdout.startsWith(`${styleText("dim", "[trimmed: the stream begins at 31]")}\n`),
    ).toBe(true);
    expect(call.stdout).toContain("129 ");
  });

  it("the text of a stream is written as it is, and each line of the timeline after its time", async () => {
    const call = await agboss([...WATCH, "--tenant", "acme", "--no-follow"], CWD, ENV);

    expect(call.stdout).toBe("09:00:00.000 started desk-start\none 09:00:02.000 tool search\n");
  });

  it("escapes embedded newlines in a timeline line as \\u{a} so one event stays on one line", async () => {
    const opened = await openExecutionStream(SqliteStreamApplication, { processEnv: ENV });
    await opened.streams.appendBatch(
      { tenantId: "acme", rootExecutionId: "e-nl", threadId: "t-nl" },
      [
        {
          at: new Date(Date.UTC(2026, 11, 1, 9, 0, 0)).toISOString(),
          tenantId: "acme",
          rootExecutionId: "e-nl",
          executionId: "e-nl",
          workflow: "w",
          event: { kind: "tool-call", step: STEP, tool: "first\nsecond" },
        },
      ],
      { maxEventsPerTree: 10, isTerminal: true },
    );
    await opened.close();

    const call = await agboss(
      [
        "executions",
        "watch",
        "e-nl",
        "--application",
        APPLICATION,
        "--tenant",
        "acme",
        "--no-follow",
      ],
      CWD,
      ENV,
    );

    expect(call.stdout).toBe("09:00:00.000 tool first\\u{a}second\n");
  });

  it("it opens the application's stream with the profile and the environment it was given, as its own command, and warns of nothing when the stream is recorded", async () => {
    opens.length = 0;
    const call = await agboss(
      [...WATCH, "--tenant", "acme", "--no-follow", "--profile", "dev"],
      CWD,
      ENV,
    );

    expect(opens).toHaveLength(1);
    expect(opens[0]?.[1]).toMatchObject({ profile: "dev", command: "agboss executions watch" });
    expect(opens[0]?.[1]).toHaveProperty(
      "processEnv.AGBOSS_SQLITE_TEST_PATH",
      ENV.AGBOSS_SQLITE_TEST_PATH,
    );
    expect(call.stderr).toBe("");
  });

  it("an execution id is needed, and no more than one", async () => {
    const none = await agboss(["executions", "watch", "--application", APPLICATION], CWD, ENV);
    const two = await agboss([...WATCH, "extra"], CWD, ENV);

    for (const call of [none, two]) {
      expect(call.code).toBe(2);
      expect(call.stderr).toContain('expected "agboss executions watch <executionId>"');
      expect(call.stderr).toContain("see agboss help executions watch");
    }
  });

  it("with no id, or more than one, the refusal is usage.missing-argument, by the command's name", async () => {
    for (const positionals of [["watch"], ["watch", "e4", "extra"]])
      await expect(
        executionWatch(asFixture<CommandContext>({ positionals, values: {} })),
      ).rejects.toMatchObject({
        kind: "usage",
        code: "usage.missing-argument",
        message:
          'expected "agboss executions watch <executionId>" — see agboss help executions watch',
      });
  });

  it("omits executionId from remote --no-follow nextCommand if positionals drops it before remoteStream re-reads it", async () => {
    let reads = 0;
    const context = asFixture<CommandContext>({
      get positionals() {
        reads += 1;
        return reads === 1 ? ["watch", "e4"] : ["watch"];
      },
      values: { "no-follow": true, remote: "https://control.example.test" },
      io: { env: {} },
    });

    await expect(executionWatch(context)).rejects.toMatchObject({
      kind: "usage",
      code: "remote.option-unsupported",
      advice: {
        nextCommand: "agboss executions get --remote https://control.example.test",
      },
    });
    expect(reads).toBe(2);
  });

  it("a wrong --after is a usage error, before anything is opened", async () => {
    const call = await agboss([...WATCH, "--after", "abc"], CWD, ENV);

    expect(call.code).toBe(2);
    expect(call.stderr).toContain('option --after needs a whole number from 0, got "abc"');
  });

  it("an application that records no stream says so, and finds no execution", async () => {
    const call = await agboss(
      [
        "executions",
        "watch",
        "e4",
        "--tenant",
        "acme",
        "--no-follow",
        "--application",
        NOT_RECORDING,
      ],
      CWD,
      { AGBOSS_SQLITE_TEST_PATH: join(CWD, "other.db") },
    );

    expect(call.code).not.toBe(0);
    expect(call.stderr).toContain("sqlite-history-application does not record execution streams");
    expect(call.stderr).toContain("set @Application({ retention: { executionStream } })");
  });
});

const NOT_RECORDING = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/history.application.ts",
  import.meta.url,
).pathname;
