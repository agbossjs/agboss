/**
 * #1774: a call the PII policies refuse goes back to the model, which writes it again. The move the model is sent next holds the call
 * without its arguments: a key is never masked, so a key that came back would refuse every later request.
 */
import { afterEach, beforeEach, describe, expect, vi, type MockInstance } from "vitest";
import {
  callTool,
  callToolWithInvalidArguments,
  callTools,
  replyWith,
  testWith,
  type ScriptedTurn,
  type ToolCallTurn,
} from "../../src/testing/index.js";
import { ScriptedChatModel } from "../../src/testing/scripted-chat-model.js";
import { answerOf, execute } from "../helpers/flow.js";
import {
  PII_KEY_VARIABLE,
  PiiApplication,
  PiiStart,
  SendEmail,
  SupportAgent,
} from "./pii.fixture.js";
import {
  approvedRecipients,
  MailApplication,
  MailerAgent,
  MailStart,
  SendApprovedEmail,
} from "./tokens.fixture.js";

const EMAIL = "zoe@example.com";
const REFUSAL = /the call was refused.*the PII policy [a-z-]+/;
let generate: MockInstance<ScriptedChatModel["_generate"]>;

/** Everything the model was sent, request by request: the arguments of the calls as well. */
const sent = (): string[] => generate.mock.calls.map(([messages]) => JSON.stringify(messages));

beforeEach(() => {
  vi.stubEnv(PII_KEY_VARIABLE, "k".repeat(40));
  vi.stubEnv("PII_APP_KEY", "a".repeat(40));
  approvedRecipients.length = 0;
  generate = vi.spyOn(ScriptedChatModel.prototype, "_generate");
});
afterEach(() => {
  generate.mockRestore();
  vi.unstubAllEnvs();
});

/** The arguments with a field the tool does not declare, named by `key`. */
const withKey = <TArgs extends object>(args: TArgs, key: string): TArgs =>
  Object.assign({ ...args }, { [key]: "x" });
const CALL = { to: "a", body: "b" };

describe("a call refused for a key", () => {
  const test = testWith(PiiApplication);

  test.for([
    ["a tokenized e-mail address", EMAIL],
    ["a ten digit order number, a phone by its form", "1700000123"],
    ["a blocked card number", "4111 1111 1111 1111"],
  ] as const)("%s: the model writes it again", async ([, key], { app, mockModel }) => {
    const script = mockModel(SupportAgent);
    script.respondWith(() =>
      script.requests.length === 1
        ? callTool(SendEmail, withKey(CALL, key))
        : script.requests.length === 2
          ? callTool(SendEmail, CALL)
          : replyWith("done"),
    );

    const run = await execute(app, PiiStart, { text: "hello" });

    expect(run).toMatchObject({ status: "finished", output: { text: "done" } });
    expect(sent()).toHaveLength(3);
    expect(sent()[1]).toMatch(REFUSAL);
    expect(sent().join()).not.toContain(key);
  });

  test("one refused beside a clean one: only the refused one loses its arguments", async ({
    app,
    mockModel,
  }) => {
    const script = mockModel(SupportAgent);
    script.respondWith(() =>
      script.requests.length === 1
        ? callTools(
            callTool(SendEmail, withKey(CALL, EMAIL)),
            callTool(SendEmail, { to: "clean", body: "kept" }),
          )
        : replyWith("done"),
    );

    const run = await execute(app, PiiStart, { text: "hello" });

    expect(run.status).toBe("finished");
    const calls = generate.mock.calls[1]?.[0].flatMap(
      (message) => (message as { tool_calls?: { args: unknown }[] }).tool_calls ?? [],
    );
    expect(calls?.map(({ args }) => args)).toEqual([{}, { to: "clean", body: "kept" }]);
  });

  test("whose arguments do not fit the tool either: refused, not only invalid", async ({
    app,
    mockModel,
  }) => {
    const script = mockModel(SupportAgent);
    script.respondWith(() =>
      script.requests.length === 1
        ? callToolWithInvalidArguments(SendEmail, { to: 5, [EMAIL]: "x" })
        : replyWith("done"),
    );

    const run = await execute(app, PiiStart, { text: "hello" });

    expect(run.status).toBe("finished");
    expect(sent()[1]).toMatch(REFUSAL);
    expect(sent()[1]).not.toContain(EMAIL);
  });

  test("to a tool the agent does not have: refused, not only unknown", async ({
    app,
    mockModel,
  }) => {
    const unknown: ToolCallTurn = {
      kind: "tool-call",
      tool: "no-such-tool",
      args: { [EMAIL]: "x" },
    };
    const script = mockModel(SupportAgent);
    script.respondWith((): ScriptedTurn =>
      script.requests.length === 1 ? unknown : replyWith("done"),
    );

    const run = await execute(app, PiiStart, { text: "hello" });

    expect(run.status).toBe("finished");
    expect(sent()[1]).toMatch(REFUSAL);
    expect(sent()[1]).not.toContain(EMAIL);
  });

  test("again and again: the agent's own limits end it", async ({ app, mockModel }) => {
    mockModel(SupportAgent).respondWith(() => callTool(SendEmail, withKey(CALL, EMAIL)));

    const run = execute(app, PiiStart, { text: "hello" });

    await expect(run).rejects.toThrow(/toolCalls|maxToolCalls/);
    expect(sent()).toHaveLength(4);
    expect(sent().join()).not.toContain(EMAIL);
  });
});

describe("a refused call beside one that waits for an approval", () => {
  const test = testWith(MailApplication, { storage: "listed" });

  test("the model reads the refusal after the pause and a restart, never the key", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    const script = mockModel(MailerAgent);
    script.respondWith(() =>
      script.requests.length === 1
        ? callTools(
            callTool(SendApprovedEmail, withKey(CALL, EMAIL)),
            callTool(SendApprovedEmail, { to: "clean", body: "kept" }),
          )
        : replyWith("done"),
    );

    const paused = await execute(app, MailStart, { text: "hello" });
    const restarted = await recoverApp();
    const done = await restarted.resume(answerOf(paused, { approved: true }));

    expect(paused.pending).toHaveLength(1);
    expect(done).toMatchObject({ status: "finished", output: { text: "done" } });
    expect(approvedRecipients).toEqual(["clean"]);
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toMatch(REFUSAL);
    expect(sent().join()).not.toContain(EMAIL);
  });
});
