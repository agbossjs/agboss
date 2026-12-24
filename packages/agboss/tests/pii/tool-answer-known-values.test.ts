/**
 * The execution's sensitive values are hidden in a tool's answer as in every other text its model reads: what is masked where
 * the call ends is not looked at again.
 */
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeEach, describe, expect, vi } from "vitest";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import {
  CRM_ANSWER,
  CrmServer,
  CrmTool,
  CUSTOMER,
  LetterTool,
  PlainDesk,
  PolicyDesk,
  RefundTool,
  TicketAgent,
  TicketStart,
  TicketTool,
} from "./tool-answer-known-values.fixture.js";

const exporter = new InMemorySpanExporter();
const seams = {
  tracerProvider: new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
};

/** Everything the exporter was given, as text. */
const traced = (): string =>
  JSON.stringify(
    exporter
      .getFinishedSpans()
      .map(({ name, attributes, events, status }) => ({ name, attributes, events, status })),
  );

const putSpy = vi.spyOn(SqliteCheckpointSaver.prototype, "put");
const writesSpy = vi.spyOn(SqliteCheckpointSaver.prototype, "putWrites");

/** Everything the checkpoint store was given, as text. */
const stored = (): string =>
  JSON.stringify([...putSpy.mock.calls, ...writesSpy.mock.calls].map((args) => args.slice(1, 3)));

beforeEach(() => {
  exporter.reset();
  putSpy.mockClear();
  writesSpy.mockClear();
});
afterAll(() => {
  vi.restoreAllMocks();
});

const REQUEST = { text: "whose is it?" };
const FOR_CUSTOMER = { execution: { userId: CUSTOMER } };

for (const [under, Desk, address] of [
  ["a policy that looks for something else", PolicyDesk, "<email>"],
  ["no policy", PlainDesk, "zoe@example.com"],
] as const)
  describe(`a tool's answer that holds a sensitive value of the execution, under ${under}`, () => {
    const test = testWith(Desk, { storage: "listed", ...seams });
    const shown = `opened by <user-id>, write to ${address}`;

    for (const [what, tool] of [
      ["an own tool", TicketTool],
      ["a tool of an MCP server", CrmTool],
      ["a tool's file", LetterTool],
    ] as const)
      test(`${what}: neither the model, the checkpoint nor the trace holds the value`, async ({
        app,
        mockModel,
        mockMcp,
      }) => {
        mockMcp(CrmServer).thenReturn({ lookup: () => Promise.resolve(CRM_ANSWER) });
        const agent = mockModel(TicketAgent).thenReturn(
          callTool(tool, { text: "the ticket" }),
          replyWith("read"),
        );

        const result = await execute(app, TicketStart, REQUEST, FOR_CUSTOMER);

        const read = JSON.stringify(agent.requests.at(-1));
        expect(result.output).toEqual({ text: "read" });
        expect.soft(read).toContain(shown);
        expect.soft(read).not.toContain(CUSTOMER);
        expect.soft(stored()).toContain("$agboss-sealed");
        expect.soft(stored()).not.toContain(CUSTOMER);
        expect.soft(traced()).toContain(tool === LetterTool ? "letter-tool" : "opened by");
        expect.soft(traced()).not.toContain(CUSTOMER);
      });

    test("a tool that runs in the pass after its approval: the same", async ({
      app,
      mockModel,
    }) => {
      const agent = mockModel(TicketAgent).thenReturn(
        callTool(RefundTool, { text: "the ticket" }),
        replyWith("refunded"),
      );

      const paused = await execute(app, TicketStart, REQUEST, FOR_CUSTOMER);
      const result = await app.resume(answerOf(paused, { approved: true }));

      const read = JSON.stringify(agent.requests.at(-1));
      expect(result.output).toEqual({ text: "refunded" });
      expect.soft(read).toContain(shown);
      expect.soft(read).not.toContain(CUSTOMER);
      expect.soft(stored()).not.toContain(CUSTOMER);
      expect.soft(traced()).toContain("opened by");
      expect.soft(traced()).not.toContain(CUSTOMER);
    });
  });
