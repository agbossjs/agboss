/**
 * #1613 AC1 and AC2(a): an application that opts in records its run's stream; what is recorded is masked, whatever the
 * split of a value across the model's tokens; an application that does not opt in records nothing.
 */
import { describe, expect } from "vitest";
import { ExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { streamWith, testWith } from "../../src/testing/index.js";
import { ms, usd } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  RecordedAgent,
  RecordedApplication,
  RecordedStart,
  RecordedShortApplication,
  UnrecordedApplication,
} from "./recorded-run.fixture.js";

const SAID = ["Contact al", "ice@exa", "mple.com or 41", "11-1111-1111-1111 today. ", "Bye."];

const recorded = testWith(RecordedApplication);
const short = testWith(RecordedShortApplication);
const unrecorded = testWith(UnrecordedApplication);

describe("an application that records its streams (#1613)", () => {
  recorded(
    "AC1: a run's stream is gapless from 1 and ends with the run, read from the store by its id",
    async ({ app, mockModel }) => {
      mockModel(RecordedAgent).thenReturn(streamWith(SAID));

      const result = await execute(app, RecordedStart, { text: "Q" });
      const events: { sequence: number; kind: string }[] = [];
      for await (const event of app.watchExecution(result.executionId, { follow: false })) {
        events.push({ sequence: event.sequence, kind: event.event.kind });
      }

      expect(events.map((event) => event.sequence)).toEqual(events.map((_, at) => at + 1));
      expect(events[0]?.kind).toBe("execution-started");
      expect(events.at(-1)?.kind).toBe("execution-ended");
      expect(events.map((event) => event.kind)).toEqual(
        expect.arrayContaining(["step-started", "text-delta", "step-ended"]),
      );
    },
  );

  recorded(
    "AC2: an email and a card said in pieces never reach the stream, for an operator or a client",
    async ({ app, mockModel }) => {
      mockModel(RecordedAgent).thenReturn(streamWith(SAID));
      const result = await execute(app, RecordedStart, { text: "Q" });

      const rows: string[] = [];
      for await (const event of app.watchExecution(result.executionId, { follow: false }))
        rows.push(JSON.stringify(event));
      const store = app.resolve(ExecutionStreamRepository);
      const slice = await store.readAfter(
        { tenantId: "default", rootExecutionId: result.executionId },
        0,
        1000,
      );

      const everything = rows.join("") + JSON.stringify(slice);
      expect(everything).not.toMatch(/alice|example\.com|4111|1111/u);
      expect(everything).toContain("<email>");
    },
  );

  recorded(
    "AC1: a client reads the chat-safe events: no step, and a reconnect from a cursor gets the events after it",
    async ({ app, mockModel }) => {
      mockModel(RecordedAgent).thenReturn(streamWith(SAID));
      const result = await execute(app, RecordedStart, { text: "Q" });

      const client = [];
      for await (const event of app.watchExecution(result.executionId, {
        follow: false,
        view: "client",
      }))
        client.push(event);
      const first = client[0]?.sequence ?? 0;
      const later = [];
      for await (const event of app.watchExecution(result.executionId, {
        follow: false,
        view: "client",
        afterSequence: first,
      }))
        later.push(event.sequence);

      expect(client.map((event) => event.event.kind)).not.toContain("step-started");
      expect(later).toEqual(client.slice(1).map((event) => event.sequence));
    },
  );
});

describe("a step's spend in the stream (#1613)", () => {
  recorded(
    "the operator view says what an agent's step spent, from its own usage; the client view never says it",
    async ({ app, mockModel }) => {
      mockModel(RecordedAgent).thenReturn(streamWith(SAID, { cost: usd(0.002) }));

      const result = await execute(app, RecordedStart, { text: "Q" });
      const operator = [];
      for await (const event of app.watchExecution(result.executionId, { follow: false }))
        operator.push(event);
      const client = [];
      for await (const event of app.watchExecution(result.executionId, {
        follow: false,
        view: "client",
      }))
        client.push(event);

      const ended = operator.filter((event) => event.event.kind === "step-ended");
      expect(ended).toHaveLength(1);
      expect(ended[0]?.event).toHaveProperty("costUsd", 0.002);
      expect(JSON.stringify(client)).not.toContain("costUsd");
    },
  );
});

describe("an application that ends the stream with the tree (#1613)", () => {
  short(
    "a stream kept until the tree ends is removed by the sweep once it ended",
    async ({ app, mockModel, clock }) => {
      mockModel(RecordedAgent).thenReturn(streamWith(SAID));
      const result = await execute(app, RecordedStart, { text: "Q" });
      const store = app.resolve(ExecutionStreamRepository);
      const key = { tenantId: "default", rootExecutionId: result.executionId };
      expect(await store.readAfter(key, 0, 10)).toMatchObject({ isTerminal: true });

      await clock.advance(ms(1000));
      const removed = await store.deleteExpired(clock.now(), () => Promise.resolve(true));

      expect(removed).toBe(1);
      expect(await store.readAfter(key, 0, 10)).toBeUndefined();
    },
  );
});

describe("an application that does not opt in (#1613)", () => {
  unrecorded(
    "nothing is recorded: the stream store has no row of the run",
    async ({ app, mockModel }) => {
      mockModel(RecordedAgent).thenReturn(streamWith(SAID));

      const result = await execute(app, RecordedStart, { text: "Q" });

      const store = app.resolve(ExecutionStreamRepository);
      expect(
        await store.readAfter({ tenantId: "default", rootExecutionId: result.executionId }, 0, 10),
      ).toBeUndefined();
    },
  );
});
