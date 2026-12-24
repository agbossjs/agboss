/**
 * #1005 AC5: `agboss run "<task>"` without --json prints the answer — streamed from the model, or
 * from the result when nothing streamed — and prints it once.
 */
import {
  ExecutionStatus,
  StreamDiscardReason,
  StreamEventKind,
  type AnyTenantApp,
  type ExecutionOutput,
} from "@agboss/core";
import { stripVTControlCharacters } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { unstreamedAnswer } from "../../src/cli/approve.js";
import type { CommandContext } from "../../src/cli/context.js";
import { KeptText } from "../../src/cli/kept-text.js";
import { reportFinished, turnLinesOf } from "../../src/cli/run-report.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { plainOf, sseServer, streamOf } from "../../../agboss/tests/models/streaming/sse-server.js";
import { agboss, fixture } from "./agboss.js";

const APPLICATION = fixture("cli/stream/stream.workflow.ts");
const servers: Awaited<ReturnType<typeof sseServer>>[] = [];
afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

async function run(argv: readonly string[], tokens: readonly string[]) {
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 };
  const server = await sseServer([streamOf(tokens, usage)], plainOf(tokens.join(""), usage));
  servers.push(server);
  const env = { OPENROUTER_API_KEY: "key", OPENROUTER_BASE_URL: `${server.url}/v1` };
  const call = await agboss(
    ["run", "--application", APPLICATION, "--ephemeral", ...argv],
    process.cwd(),
    env,
  );
  return { call, requests: server.requests };
}

describe("#1005 AC5: agboss run prints the answer", () => {
  it("streams the model's tokens to stdout, the answer once, with the cost on stderr", async () => {
    const { call, requests } = await run(["What is the answer?"], ["The ", "answer is ", "42."]);

    expect(call.code).toBe(0);
    expect(requests.some((request) => request.body.stream === true)).toBe(true);
    expect(call.stdout.trim()).toBe("The answer is 42.");
    expect(call.stderr).toMatch(/cost: /);
  });

  it("--json keeps stdout for the envelope: the answer is its text, the stream goes to stderr", async () => {
    const { call } = await run(["What is the answer?", "--json"], ["The answer is 42."]);

    expect(JSON.parse(call.stdout)).toMatchObject({ result: { text: "The answer is 42." } });
    expect(call.stderr).toContain("The answer is 42.");
  });
});

describe("#1626: what the model wrote does nothing to the terminal", () => {
  const PIECES = [
    "Paid\u001b[2",
    "J\u001b]52;c;cm0=",
    "\u0007 \u202e42\u009b1m \u{1f469}\u200d\u{1f4bb}\r\n",
    "Done.",
  ];
  const SHOWN = "Paid 42 \u{1f469}\u200d\u{1f4bb}\nDone.";

  it("streamed: controls, sequences split between tokens and bidi overrides are gone, the emoji is whole, the answer is printed once", async () => {
    const { call } = await run(["What is the answer?"], PIECES);

    expect(call.stdout.trim()).toBe(SHOWN);
  });

  it("--json: the stream on stderr is as clean, the text of the envelope is the model's own", async () => {
    const { call } = await run(["What is the answer?", "--json"], PIECES);

    expect(call.stderr).toContain(SHOWN);
    expect(call.stderr).not.toMatch(/[^\P{Cc}\n\t]|\u202e/u);
    expect(JSON.parse(call.stdout)).toMatchObject({ result: { text: PIECES.join("") } });
    expect(call.stdout).not.toMatch(/[^\P{Cc}\n]|\u202e/u);
  });

  it("a turn of agboss chat: the answer as clean, and an id of the thread makes no line of its own", () => {
    const spend = { totalUsd: 0, calls: 0, unknownCalls: 0, byCategory: {}, trace: [] };
    const lines = turnLinesOf(
      asFixture<ExecutionOutput>({
        output: { text: PIECES.join("") },
        threadId: "t\n  finish\u001b[2J",
        path: [],
        status: ExecutionStatus.Finished,
        spend,
      }),
    ).map(stripVTControlCharacters);

    expect(lines[0]).toBe(`agent › ${SHOWN}`);
    expect(lines[1]).toBe("  thread t\\u{a}  finish\\u{1b}[2J");
    expect(lines).toHaveLength(5);
  });

  it("printed from the result: as clean", () => {
    let stdout = "";
    const write = (text: string): unknown => (stdout += text);
    const spend = { totalUsd: 0, calls: 0, unknownCalls: 0, byCategory: {}, trace: [] };
    reportFinished(
      asFixture<CommandContext>({
        json: false,
        io: { stdout: { write }, stderr: { write: () => undefined } },
        warn: () => undefined,
      }),
      asFixture<AnyTenantApp>({ name: "a" }),
      asFixture<ExecutionOutput>({ output: { text: PIECES.join("") }, path: [], spend }),
      new KeptText(),
    );

    expect(stdout.trim()).toBe(SHOWN);
  });
});

describe("#1005 AC5 / #1123 AC2: the answer from the result unless it is already on the screen", () => {
  it("is the result's text, a JSON output as JSON, nothing for no output or the kept text being the output", () => {
    expect(unstreamedAnswer({ output: { text: "From the result." } }, "")).toBe("From the result.");
    expect(unstreamedAnswer({ output: { n: 1 } }, "")).toBe('{\n  "n": 1\n}');
    expect(unstreamedAnswer({ output: undefined }, "")).toBeUndefined();
    expect(unstreamedAnswer({ output: undefined }, "something")).toBeUndefined();
    expect(unstreamedAnswer({ output: { text: "streamed" } }, "streamed")).toBeUndefined();
    expect(unstreamedAnswer({ output: { text: "streamed" } }, " streamed\n")).toBeUndefined();
    expect(unstreamedAnswer({ output: { text: " streamed\n" } }, "streamed")).toBeUndefined();
  });

  it("#1123 AC2: a kept text that is not the output (another step's) does not suppress the answer", () => {
    expect(unstreamedAnswer({ output: { text: "Final." } }, "Let me refund that now.")).toBe(
      "Final.",
    );
  });
});

describe("#1123 AC2: the kept text of a stream", () => {
  const step = { agent: "a", visit: 1, branch: "e", attempt: 1 };

  it("is the deltas of the steps that were not retracted; a retracted one is gone, a retry is another step", () => {
    const kept = new KeptText();

    kept.hear({ kind: StreamEventKind.TextDelta, delta: "Let me ", step });
    kept.hear({ kind: StreamEventKind.TextDelta, delta: "refund.", step });
    kept.hear({ kind: StreamEventKind.ToolCall, tool: "t", step });
    kept.hear({ kind: StreamEventKind.Discarded, step, reason: StreamDiscardReason.ToolTurn });
    expect(kept.text()).toBe("");

    kept.hear({ kind: StreamEventKind.TextDelta, delta: "Done", step: { ...step, attempt: 2 } });
    kept.hear({ kind: StreamEventKind.TextDelta, delta: "!", step: { ...step, attempt: 2 } });
    kept.hear({ kind: StreamEventKind.TextDelta, delta: "Other", step: { ...step, agent: "b" } });
    expect(kept.text()).toBe("Done!Other");

    kept.hear({
      kind: StreamEventKind.Discarded,
      step: { ...step, attempt: 2 },
      reason: StreamDiscardReason.JudgeRejected,
    });
    expect(kept.text()).toBe("Other");
  });

  it("a step that is retracted and answers again under the same key is kept again", () => {
    const kept = new KeptText();
    kept.hear({ kind: StreamEventKind.TextDelta, delta: "old", step });
    kept.hear({ kind: StreamEventKind.Discarded, step, reason: StreamDiscardReason.ToolTurn });
    kept.hear({ kind: StreamEventKind.TextDelta, delta: "new", step });
    expect(kept.text()).toBe("new");
  });
});
