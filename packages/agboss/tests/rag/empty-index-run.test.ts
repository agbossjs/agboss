/**
 * An execution whose knowledge base was never loaded fails by default with `StepError.RagIndexEmpty`, whoever searched —
 * the context, a tool, a child — and never asks its model; `.onError` may take it, `EmptyIndexPolicy.Continue` lets the
 * step go on; an index whose documents match nothing is no failure.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../../src/app/types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import type { Class } from "../../src/index.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { RagScope } from "../../src/rag/types.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import type { ToolCallTurn } from "../../src/testing/turns.js";
import { execute } from "../helpers/flow.js";
import {
  BY_TOOL,
  CAUGHT,
  CONTEXT,
  desk,
  EmptyIndexApplication,
  LENIENT,
  PARENT,
} from "./fixtures/empty-index.application.js";

const QUESTION = { text: "When is my refund paid?" };

let app: App;
let book: ScriptBook;
beforeEach(async () => {
  Object.assign(desk, { documents: 0, reads: 0, checks: 0 });
  book = new ScriptBook();
  app = await createTestAppWith(EmptyIndexApplication, { gateway: createScriptedGateway(book) });
});
afterEach(() => app.close());

/** The `StepError.RagIndexEmpty` behind the failure of an execution. */
async function emptyIndexOf(start: Class): Promise<StepError.RagIndexEmpty | undefined> {
  const failed = await execute(app, start, QUESTION).catch((error: unknown) => error);
  for (let error = failed; error instanceof Error; error = error.cause)
    if (error instanceof StepError.RagIndexEmpty) return error;
  return undefined;
}

describe("an index nobody built", () => {
  it("as the context: fails the step before its model is asked, read once, naming the base and the command", async () => {
    const error = await emptyIndexOf(CONTEXT.start);

    expect(error).toMatchObject({
      code: "step.rag-index-empty",
      kind: "rag-index-empty",
      rag: "strict-docs-rag",
      scope: RagScope.Tenant,
      command: "agboss rag index --rag strict-docs-rag --tenant <id>",
    });
    expect(error?.message).toBe(
      'Knowledge base "strict-docs-rag": its index holds no documents of this execution\'s tenant — load them with `agboss rag index --rag strict-docs-rag --tenant <id>`, or declare @Rag({ onEmptyIndex: EmptyIndexPolicy.Continue }) to go on without them',
    );
    expect(desk).toMatchObject({ reads: 1, checks: 1 });
    expect(book.scriptOf("agent:context-agent").requests).toHaveLength(0);
  });

  it("by a tool: fails the step — no tool error the model answers from, nor a second search", async () => {
    const search: ToolCallTurn = {
      kind: "tool-call",
      tool: "by-tool-search-tool",
      args: { query: "refund" },
    };
    book.scriptOf("agent:by-tool-agent").thenReturn(search, replyWith("never"));

    expect(await emptyIndexOf(BY_TOOL.start)).toMatchObject({ rag: "strict-docs-rag" });
    expect(desk).toMatchObject({ reads: 1, checks: 1 });
    expect(book.scriptOf("agent:by-tool-agent").requests).toHaveLength(1);
  });

  it("in a child workflow: the parent's failure has it as its cause", async () => {
    expect(await emptyIndexOf(PARENT.start)).toMatchObject({ rag: "strict-docs-rag" });
    expect(desk.reads).toBe(1);
  });

  it("in a dry run: fails as the live run does", async () => {
    await expect(app.simulate(CONTEXT.start as never, QUESTION as never)).rejects.toThrow(
      "its index holds no documents",
    );
  });

  it(".onError(StepError.RagIndexEmpty) takes it, and what the search spent is billed once", async () => {
    const result = await execute(app, CAUGHT.start, QUESTION);

    expect(result.output).toEqual({ text: "The help center is not loaded yet." });
    expect(result.spend.byCategory.rag).toBeCloseTo(0.0005, 10);
  });

  it("onEmptyIndex: Continue answers without the documents, and the index is not asked", async () => {
    book.scriptOf("agent:lenient-agent").thenReturn(replyWith("I have no documents yet."));

    const result = await execute(app, LENIENT.start, QUESTION);

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(desk).toMatchObject({ reads: 1, checks: 0 });
  });

  it("the next execution after the documents are loaded answers, with no restart", async () => {
    expect(await emptyIndexOf(CONTEXT.start)).toBeDefined();
    desk.documents = 1;
    book.scriptOf("agent:context-agent").thenReturn(replyWith("In five days."));

    expect((await execute(app, CONTEXT.start, QUESTION)).status).toBe(ExecutionStatus.Finished);
  });
});

describe("an index with documents", () => {
  beforeEach(() => {
    desk.documents = 3;
  });

  it("that match nothing: the step goes on, as before", async () => {
    book.scriptOf("agent:context-agent").thenReturn(replyWith("I do not know."));

    const result = await execute(app, CONTEXT.start, { text: "Where is my parcel?" });

    expect(result.status).toBe(ExecutionStatus.Finished);
    expect(desk).toMatchObject({ reads: 1, checks: 1 });
  });

  it("that match: nothing more is asked of the index", async () => {
    book.scriptOf("agent:context-agent").thenReturn(replyWith("In five days."));

    await execute(app, CONTEXT.start, QUESTION);

    expect(desk).toMatchObject({ reads: 1, checks: 0 });
  });
});
