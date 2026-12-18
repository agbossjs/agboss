/**
 * #1622 AC4: an interaction keeps `requestSummary` beside its opaque hash, and a replay that misses (or meets a
 * stale component) says which field differs from the closest recording — as data (`error.cassetteDiff`)
 * and as lines of the message. A cassette recorded before the summary replays as it did.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { AIMessage, HumanMessage, SystemMessage } from "../../src/langchain-adapter/messages.js";
import { blockOfPart } from "../../src/models/content.js";
import {
  CassetteChange,
  CassetteMissingError,
  callTool,
  replyWith,
  routeTo,
  StaleCassetteError,
  testWith,
  VcrMode,
} from "../../src/testing/index.js";
import { Cassette } from "../../src/testing/vcr-cassette.js";
import {
  cassetteDiffOf,
  diffLinesOf,
  MAX_DIFF_LINES,
  MAX_DIFF_VALUE,
} from "../../src/testing/vcr-diff.js";
import type { Interaction } from "../../src/testing/vcr-file.js";
import {
  chatSummaryOf,
  decideSummaryOf,
  decisionSummaryOf,
  embedSummaryOf,
  EMBED_PREVIEW_LENGTH,
  type RecordedRequestSummary,
} from "../../src/testing/vcr-summary.js";
import { cassetteFileOf } from "../../src/testing/vcr.js";
import { execute } from "../helpers/flow.js";
import {
  ChatStart,
  DeskApplication,
  OrderStatus,
  Reply,
  Support,
} from "./fixtures/desk.workflow.js";
import { recordDesk } from "./fixtures/vcr-recording.js";

const dir = mkdtempSync(join(tmpdir(), "vcr-diff-"));
const FILE = "agents.cassette.json";
const KEY = "agent:refund-agent";
const identity = (failure: Error): Error => failure;

type ChatSummary = Extract<RecordedRequestSummary, { kind: "chat" }>;

const chat = (over: Partial<ChatSummary> = {}): ChatSummary => ({
  kind: "chat",
  model: "gpt-4o",
  tools: ["lookup-order"],
  messages: [
    { role: "system", content: "You refund orders." },
    { role: "human", content: "Refund order 42" },
  ],
  ...over,
});

/** A recorded chat interaction of the refund agent whose request is `summary`. */
const recorded = (summary: RecordedRequestSummary, request = "hash-a"): Interaction => ({
  kind: "chat",
  key: KEY,
  request,
  requestSummary: summary,
  reply: { content: "ok" },
});

/** The `CassetteMissingError` a run ended with; any other end fails the test. */
async function missOf(run: Promise<unknown>): Promise<CassetteMissingError> {
  const failure: unknown = await run.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(failure instanceof CassetteMissingError))
    throw new Error("the run did not miss its cassette");
  return failure;
}

const diffOf = (actual: RecordedRequestSummary | undefined, interactions: readonly Interaction[]) =>
  cassetteDiffOf({ file: FILE, key: KEY, kind: "chat", actual, interactions });

describe("AC4: computes structured CassetteDiff on prompt, tool, and model misses", () => {
  it("AC4: a changed message names the message and its field: messages[1].content, recorded and actual", () => {
    const now = chat({
      messages: [
        { role: "system", content: "You refund orders." },
        { role: "human", content: "Refund order 43" },
      ],
    });

    const diff = diffOf(now, [recorded(chat())]);

    expect(diff).toEqual({
      file: FILE,
      key: KEY,
      kind: "chat",
      recordedForKey: 1,
      closestMatchIndex: 0,
      differences: [
        { path: "messages[1].content", recorded: "Refund order 42", actual: "Refund order 43" },
      ],
    });
  });

  it("AC4: a changed tool list and a changed model are each one field of their own", () => {
    const now = chat({ model: "gpt-4.1", tools: ["lookup-order", "issue-refund"] });

    const { differences } = diffOf(now, [recorded(chat())]);

    expect(differences).toEqual([
      { path: "model", recorded: "gpt-4o", actual: "gpt-4.1" },
      { path: "tools", recorded: ["lookup-order"], actual: ["lookup-order", "issue-refund"] },
    ]);
  });

  it("AC4: a message that was added or removed is shown whole, the other fields untouched", () => {
    const extra = { role: "ai", content: "Which order?" };
    const longer = chat({ messages: [...chat().messages, extra] });

    expect(diffOf(longer, [recorded(chat())]).differences).toEqual([
      { path: "messages[2]", recorded: undefined, actual: extra },
    ]);
    expect(diffOf(chat(), [recorded(longer)]).differences).toEqual([
      { path: "messages[2]", recorded: extra, actual: undefined },
    ]);
  });

  it("AC4: of several recordings of the component, the closest one — fewest differing fields, the first of a tie — is compared", () => {
    const far = chat({ model: "other", tools: [], messages: [] });
    const near = chat({ tools: ["lookup-order", "issue-refund"] });
    const interactions = [recorded(far, "a"), recorded(near, "b"), recorded(near, "c")];

    const diff = diffOf(chat(), interactions);

    expect(diff.closestMatchIndex).toBe(1);
    expect(diff.recordedForKey).toBe(3);
    expect(diff.differences.map((field) => field.path)).toEqual(["tools"]);
  });

  it("AC4: only a recording of the same component and kind is compared", () => {
    const other = { ...recorded(chat()), key: "agent:other-agent" };
    const decision = { ...recorded(chat()), kind: "decision" } as Interaction;

    const diff = diffOf(chat({ model: "x" }), [other, decision]);

    expect(diff.closestMatchIndex).toBeUndefined();
    expect(diff.differences).toEqual([]);
    expect(diff.recordedForKey).toBe(1);
  });

  it("AC4: a recording with no summary (a version 2 cassette from before) is no one to compare: no closest match, no throw", () => {
    const old = { ...recorded(chat()), requestSummary: undefined } as Interaction;

    expect(diffOf(chat(), [old])).toEqual({
      file: FILE,
      key: KEY,
      kind: "chat",
      recordedForKey: 1,
      differences: [],
    });
    expect(diffOf(undefined, [recorded(chat())]).closestMatchIndex).toBeUndefined();
    expect(diffLinesOf(diffOf(chat(), [old]))).toEqual([]);
  });

  it("AC4: the diff is JSON-serializable and survives a round trip unchanged", () => {
    const diff = diffOf(chat({ model: "x" }), [recorded(chat())]);

    expect(JSON.parse(JSON.stringify(diff))).toEqual(diff);
  });

  it("AC4: the lines of the message are bounded to 12 lines and 400 characters a value", () => {
    const messages = Array.from({ length: 30 }, (_, index) => ({
      role: "human",
      content: `was ${String(index)}`,
    }));
    const changed = messages.map((message) => ({ ...message, content: "x".repeat(1000) }));

    const lines = diffLinesOf(diffOf(chat({ messages: changed }), [recorded(chat({ messages }))]));

    // the closest recording's line, MAX_DIFF_LINES differences, one line of how many are left out
    expect(lines).toHaveLength(MAX_DIFF_LINES + 2);
    expect(lines[0]).toBe("  closest recording: interactions[0] of agent:refund-agent");
    expect(lines.at(-1)).toBe("  … and 18 more differences");
    const shown = lines[1] ?? "";
    expect(shown).toContain('messages[0].content: recorded "was 0" → now "xxx');
    expect(shown.length).toBeLessThan(MAX_DIFF_VALUE + 80);
    expect(shown.endsWith("…")).toBe(true);
  });

  it("AC4: a router's decision, a judge's decide and an embeddings batch each differ by their own fields", () => {
    const decision = decisionSummaryOf("m", "route it", { text: "a" }, { choices: 2 });
    const decide = decideSummaryOf("m", { answer: "a" }, ["q1"]);
    const embed = embedSummaryOf("e", ["one", "two"], 256, "search");
    const of = (
      kind: "decision" | "decide" | "embed",
      actual: RecordedRequestSummary,
      was: RecordedRequestSummary,
    ) =>
      cassetteDiffOf({
        file: FILE,
        key: "x:y",
        kind,
        actual,
        interactions: [{ ...recorded(was), key: "x:y", kind } as Interaction],
      }).differences;

    expect(
      of("decision", decisionSummaryOf("m", "route it", { text: "b" }, { choices: 2 }), decision),
    ).toEqual([{ path: "input", recorded: { text: "a" }, actual: { text: "b" } }]);
    expect(of("decide", decideSummaryOf("m", { answer: "a" }, ["q1", "q2"]), decide)).toEqual([
      { path: "questions", recorded: ["q1"], actual: ["q1", "q2"] },
    ]);
    expect(of("embed", embedSummaryOf("e", ["one", "three"], 256, "search"), embed)).toEqual([
      { path: "textsPreview", recorded: ["one", "two"], actual: ["one", "three"] },
    ]);
  });

  it("AC4: an embeddings batch keeps its texts cut to 160 characters", () => {
    const summary = embedSummaryOf("e", ["y".repeat(500)], undefined, undefined);

    expect(summary).toEqual({
      kind: "embed",
      model: "e",
      count: 1,
      textsPreview: ["y".repeat(EMBED_PREVIEW_LENGTH)],
    });
  });

  it("AC4: a chat summary shows roles, text, tool names and tool calls — a file part as { kind, mediaType, sha256 }, never its bytes", () => {
    const bytes = Buffer.from("secret raw bytes of a statement").toString("base64");
    const part = blockOfPart({
      kind: "file",
      mediaType: "application/pdf",
      filename: "a.pdf",
      data: bytes,
    });

    const summary = chatSummaryOf(
      "gpt-4o",
      [
        new SystemMessage("rules"),
        new HumanMessage({ content: [{ type: "text", text: "see" }, part] }),
        new AIMessage({ content: "", tool_calls: [{ id: "1", name: "lookup", args: { id: 7 } }] }),
      ],
      [{ name: "lookup" }, { type: "function", function: { name: "refund" } }, {}],
    );

    expect(summary).toMatchObject({
      kind: "chat",
      model: "gpt-4o",
      tools: ["lookup", "refund", "(unnamed tool)"],
    });
    const messages = (summary as ChatSummary).messages;
    expect(messages.map((message) => message.role)).toEqual(["system", "human", "ai"]);
    expect(messages[1]?.content).toEqual([
      { type: "text", text: "see" },
      {
        type: "agboss_part",
        kind: "file",
        mediaType: "application/pdf",
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
    ]);
    expect(messages[2]?.toolCalls).toEqual([{ name: "lookup", args: { id: 7 } }]);
    expect(JSON.stringify(summary)).not.toContain(bytes);
  });
});

describe("AC4: a miss and a stale component carry the diff", () => {
  it("AC4: CassetteMissingError holds cassetteDiff and the diff lines in its message", () => {
    const file = join(dir, "miss.cassette.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        interactions: [recorded(chat({ model: "gpt-4.1" }), "was")],
      }),
    );
    const opened = Cassette.replaying(
      file,
      { of: (key) => ({ component: key }), knows: () => false, names: () => [] },
      identity,
    );

    let caught: unknown;
    try {
      opened.chat(KEY, "now", chat({ model: "gpt-4o" }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CassetteMissingError);
    const error = caught as CassetteMissingError;
    expect(error.cassetteDiff).toMatchObject({
      key: KEY,
      kind: "chat",
      recordedForKey: 1,
      closestMatchIndex: 0,
      differences: [{ path: "model", recorded: "gpt-4.1", actual: "gpt-4o" }],
    });
    expect(error.message).toContain(
      `${file} has no recording of this ${KEY} request (1 recorded for ${KEY}: a prompt, tool or input changed)`,
    );
    expect(error.message).toContain(`closest recording: interactions[0] of ${KEY}`);
    expect(error.message).toContain('model: recorded "gpt-4.1" → now "gpt-4o"');
  });

  it("AC4: a miss with nothing to compare keeps its one-line message and holds a diff with no differences", () => {
    const file = join(dir, "bare.cassette.json");
    writeFileSync(file, JSON.stringify({ version: 2, interactions: [] }));
    const opened = Cassette.replaying(
      file,
      { of: (key) => ({ component: key }), knows: () => false, names: () => [] },
      identity,
    );

    const error = (() => {
      try {
        opened.chat(KEY, "now", chat());
      } catch (failure) {
        return failure as CassetteMissingError;
      }
      throw new Error("no miss");
    })();

    expect(error.message.split("\n")).toHaveLength(1);
    expect(error.cassetteDiff).toMatchObject({ recordedForKey: 0, differences: [] });
  });

  it("AC4: a call made with no summary still misses cleanly (a caller that has none to give)", () => {
    const file = join(dir, "nosummary.cassette.json");
    writeFileSync(file, JSON.stringify({ version: 2, interactions: [recorded(chat())] }));
    const opened = Cassette.replaying(
      file,
      { of: (key) => ({ component: key }), knows: () => false, names: () => [] },
      identity,
    );

    expect(() => opened.chat(KEY, "now")).toThrow(CassetteMissingError);
  });

  it("AC4: StaleCassetteError holds the changes and the diff of the call against the closest recording", () => {
    const error = new StaleCassetteError({
      file: FILE,
      component: "refund-agent",
      changes: [CassetteChange.Prompt],
      cassetteDiff: diffOf(chat({ model: "x" }), [recorded(chat())]),
    });

    expect(error.cassetteDiff?.differences).toEqual([
      { path: "model", recorded: "gpt-4o", actual: "x" },
    ]);
    expect(error.message).toContain('model: recorded "gpt-4o" → now "x"');
    expect(
      new StaleCassetteError({ file: FILE, component: "a", changes: [] }).cassetteDiff,
    ).toBeUndefined();
  });
});

describe("AC4: recorded cassettes show their requests", () => {
  const file = cassetteFileOf({ cassetteName: "desk-summary", dir });
  const record = async (): Promise<void> => {
    await recordDesk(file, "Where is order 42?", (book) => {
      book.scriptOf("router:main-router").thenReturn(routeTo(Support));
      book
        .scriptOf("agent:support-agent")
        .thenReturn(callTool(OrderStatus, { orderId: "42" }), replyWith("Shipped."));
    });
  };
  beforeAll(record);
  const read = (): {
    version: number;
    interactions: {
      kind: string;
      key: string;
      requestSummary?: { kind: string; model?: string };
    }[];
  } => JSON.parse(readFileSync(file, "utf8")) as ReturnType<typeof read>;

  it("AC4: every new interaction of every kind has a requestSummary of its own kind, in a version 2 file", async () => {
    const content = read();

    expect(content.version).toBe(2);
    expect(content.interactions.length).toBeGreaterThan(0);
    for (const interaction of content.interactions)
      expect(interaction.requestSummary?.kind).toBe(interaction.kind);
    const agent = content.interactions.find((interaction) => interaction.kind === "chat");
    expect(agent?.requestSummary).toMatchObject({ kind: "chat", tools: expect.any(Array) });
  });

  const replay = testWith(DeskApplication, {
    vcr: { cassetteName: "desk-summary", dir, mode: VcrMode.Replay },
  });

  replay(
    "AC4: a changed input misses with the field that changed, from the closest recording",
    async ({ app }) => {
      const error = await missOf(execute(app, ChatStart, { text: "Where is order 7?" }));

      expect(error.cassetteDiff?.closestMatchIndex).toBeTypeOf("number");
      expect(error.cassetteDiff?.differences.length).toBeGreaterThan(0);
      expect(error.message).toContain("closest recording: interactions[");
      expect(error.message).toMatch(/recorded .* → now /u);
    },
  );

  const bare = cassetteFileOf({ cassetteName: "desk-no-summary", dir });
  beforeAll(async () => {
    await recordDesk(bare, "Where is order 42?", (book) => {
      book.scriptOf("router:main-router").thenReturn(routeTo(Support));
      book
        .scriptOf("agent:support-agent")
        .thenReturn(callTool(OrderStatus, { orderId: "42" }), replyWith("Shipped."));
    });
    const content = JSON.parse(readFileSync(bare, "utf8")) as {
      interactions: Record<string, unknown>[];
    };
    for (const interaction of content.interactions) delete interaction.requestSummary;
    writeFileSync(bare, JSON.stringify(content));
  });

  const replayOld = testWith(DeskApplication, {
    vcr: { cassetteName: "desk-no-summary", dir, mode: VcrMode.Replay },
  });

  replayOld(
    "AC4: a version 2 cassette with no requestSummary replays unchanged, and a miss on it still fails clearly",
    async ({ app }) => {
      const result = await execute(app, ChatStart, { text: "Where is order 42?" });
      expect(result).toFinishWith(Reply, { text: "Shipped." });

      const miss = await missOf(execute(app, ChatStart, { text: "Where is order 7?" }));
      expect(miss.cassetteDiff?.differences).toEqual([]);
      expect(miss.message).not.toContain("closest recording");
    },
  );
});
