/**
 * #1626 (review r3: G2, G9, G10): what the answer and the audit say of a change that failed. Only an error known to come
 * before any write is a refusal; every other one, and every one that left the change under way, may have run — on each
 * changing route — unless the request changes nothing (a dry run, an export).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withinChange } from "../../../src/core/made-change.js";
import { invalidDto } from "../../../src/dto/errors.js";
import { AGBossError } from "../../../src/core/errors.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { PauseError } from "../../../src/core/error-families/pause-errors.js";
import { ErasureInProgressError } from "../../../src/core/erasure-errors.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { ErasureAbandonNotKeptError } from "../../../src/app/erase-options.js";
import { ErasureError, ErasureNoKeyError } from "../../../src/app/erase-scope.js";
import {
  inFlightError,
  notFoundError,
  notPendingError,
  payloadTooLargeError,
} from "../../../src/app/outbound-call-errors.js";
import { kilobytes } from "../../../src/units/index.js";
import { fakeApp, post, serve, TOKENS, type FakeApp, type Served } from "./listener-fixture.js";

const CALL = { call: "charge", target: "bank", operation: "transfer" };
const TOO_LARGE = payloadTooLargeError({
  ...{ call: "charge", part: "result" as const },
  ...{ size: kilobytes(65), maxPayloadSize: kilobytes(64) },
});

let fake: FakeApp;
let served: Served;
beforeEach(async () => {
  fake = fakeApp();
  served = await serve(fake);
});
afterEach(async () => {
  await served.stop();
});

const outcomeOf = async (): Promise<Record<string, unknown> | undefined> => {
  const outcomes = () =>
    fake.lines.filter(
      (line) => line.code === "control.audit" && line.attributes?.phase === "outcome",
    );
  await vi.waitFor(() => {
    expect(outcomes()).toHaveLength(1);
  });
  return outcomes()[0]?.attributes;
};
const asAdmin = (path: string, body: unknown = {}) =>
  post(served, `/control/v1${path}`, TOKENS.admin, body);
const MAY_HAVE_RUN =
  "the change failed after it was asked: it may have been made, in whole or in part";

/** Every route that changes something: its path, a body it takes and the call of the application it makes. */
const CHANGES: readonly (readonly [string, object, string])[] = [
  ["/pauses/p1/answer", { reply: "yes" }, "resume"],
  ["/pauses/p1/reassign", { assignees: ["a"] }, "reassignPause"],
  ["/pauses/p1/timeout", { clear: true }, "setPauseTimeout"],
  ["/threads/t1/cancel", {}, "cancel"],
  ["/threads/t1/stop", {}, "stop"],
  ["/threads/t1/pause", {}, "pause"],
  ["/threads/t1/unpause", {}, "unpause"],
  ["/threads/t1/steer", { instruction: "go", unpause: true }, "steer"],
  ["/holds/lift", { all: true }, "liftHold"],
  ["/holds/cancel", { all: true }, "cancelHeld"],
  ["/executions/e1/feedback", { score: 1, kind: "k" }, "recordFeedback"],
  [
    "/outbound-calls/c1/settle",
    { outcome: "executed", reason: "in the books" },
    "settleOutboundCall",
  ],
  ["/snapshots/activate", { buildId: "b" }, "activateBuild"],
  ["/erase", { selection: { tenantId: "acme", ownerId: "u" } }, "eraseData"],
  ["/erase/j1/cancel", {}, "cancelErasure"],
];

describe("#1626 G2: a failure that is not known to come before a write", () => {
  beforeEach(() => {
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "acme" } });
  });

  it.each(CHANGES)(
    "%s %j: an error of the application's code may have run",
    async (path, body, method) => {
      fake.outcomes.set(
        method,
        new StepError.Action({ message: "db password", cause: undefined } as never),
      );
      const answer = await asAdmin(path, body);
      expect([answer.status, answer.body.error]).toEqual([
        500,
        { code: "step.action", message: MAY_HAVE_RUN, mayHaveRun: true },
      ]);
      expect(await outcomeOf()).toMatchObject({
        status: 500,
        outcome: "failed",
        errorCode: "step.action",
        mayHaveRun: true,
      });
    },
  );

  it.each(CHANGES)("%s %j: so may one with no code", async (path, body, method) => {
    fake.outcomes.set(method, new Error("db password"));
    const answer = await asAdmin(path, body);
    expect([answer.status, answer.body.error]).toEqual([
      500,
      { code: "control.failed", message: MAY_HAVE_RUN, mayHaveRun: true },
    ]);
  });

  it.each([
    ["validation.dto-invalid", invalidDto({ dto: "D", issues: [] })],
    ["pause.not-paused", new PauseError.NotPaused({ message: "m" })],
    ["execution.already-terminal", new ExecutionError.AlreadyTerminal({ message: "m" })],
  ])("%s is a refusal, but not when it left a change that was under way", async (code, error) => {
    fake.outcomes.set("steer", error);
    const refused = await asAdmin("/threads/t1/steer", { instruction: "go" });
    expect(refused.status).toBe(code.startsWith("validation") ? 400 : 409);
    expect(refused.body.error).not.toHaveProperty("mayHaveRun");

    await expect(withinChange(() => Promise.reject(error))).rejects.toBe(error);
    const late = await asAdmin("/threads/t1/steer", { instruction: "go" });
    expect(late).toMatchObject({ status: 500, body: { error: { code, mayHaveRun: true } } });
  });

  it.each([
    [409, new ExecutionError.ThreadOwnerMismatch({ message: "m" })],
    [404, new ExecutionError.UnknownThread({ message: "m" })],
    [409, new ErasureError("m")],
    [409, new ErasureNoKeyError("m")],
    [409, new ErasureAbandonNotKeptError("j1")],
    [409, new ErasureInProgressError()],
    [409, new ExecutionError.Erased({ tenantId: "t", rootExecutionId: "r" })],
    [409, inFlightError(CALL)],
    [404, notFoundError("k-1")],
    [409, notPendingError({ ...CALL, idempotencyKey: "k-1", status: "completed" })],
    [409, TOO_LARGE],
  ])(
    "%i: an error raised before any write is a refusal in the answer and the audit",
    async (status, error) => {
      fake.outcomes.set("cancel", error);
      const answer = await asAdmin("/threads/t1/cancel");
      expect([answer.status, answer.body.error]).toEqual([
        status,
        { code: error.code, message: "the application refused the request" },
      ]);
      const outcome = await outcomeOf();
      expect(outcome).toMatchObject({ status, outcome: "refused", errorCode: error.code });
      expect(outcome).not.toHaveProperty("mayHaveRun");
    },
  );

  it("a code nobody has listed may have run", async () => {
    class NewError extends AGBossError {
      static override readonly code: string = "execution.brand-new";
    }
    fake.outcomes.set("cancel", new NewError("m"));
    expect((await asAdmin("/threads/t1/cancel")).body.error).toMatchObject({ mayHaveRun: true });
  });

  it("a failure before the change is asked has not run: the read of a job to cancel", async () => {
    fake.outcomes.set("erasureStatus", new Error("the store is down"));
    const answer = await asAdmin("/erase/j1/cancel");
    expect([answer.status, answer.body.error]).toEqual([
      500,
      { code: "control.failed", message: "the request failed" },
    ]);
    expect(await outcomeOf()).not.toHaveProperty("mayHaveRun");
  });

  it.each([
    ["/threads/t1/cancel", { dryRun: true }, "getStatusHistory"],
    ["/pauses/p1/timeout", { clear: true, dryRun: true }, "listPauses"],
    ["/holds/cancel", { all: true, dryRun: true }, "cancelHeld"],
    ["/snapshots/activate", { buildId: "b", dryRun: true }, "activateBuild"],
    ["/erase", { dryRun: true, selection: { tenantId: "acme", ownerId: "u" } }, "eraseData"],
  ])("%s %j changes nothing, so its failure has not run", async (path, body, method) => {
    fake.outcomes.set(method, new Error("the store is down"));
    const answer = await asAdmin(path, body);
    expect([answer.status, answer.body.error]).toEqual([
      500,
      { code: "control.failed", message: "the request failed" },
    ]);
    const outcome = await outcomeOf();
    expect(outcome).toMatchObject({ outcome: "failed" });
    expect(outcome).not.toHaveProperty("mayHaveRun");
  });

  it("nor does an export", async () => {
    fake.app.resolve = ((resolve) => (token: unknown) => {
      if (typeof token === "function" && token.name === "ExecutionHistoryRepository")
        return { query: () => Promise.reject(new Error("the store is down")) };
      return resolve(token as never);
    })(fake.app.resolve.bind(fake.app)) as never;
    const answer = await asAdmin("/executions/export", { allTenants: true });
    expect([answer.status, answer.body.error]).toEqual([
      500,
      { code: "control.failed", message: "the request failed" },
    ]);
    expect(await outcomeOf()).not.toHaveProperty("mayHaveRun");
  });

  it("an erasure whose stream broke after its first line says so in its last one", async () => {
    Object.assign(fake.app, {
      eraseData: async (
        _selection: unknown,
        options: { readonly provenanceManifest: (entry: unknown) => Promise<void> },
      ) => {
        await options.provenanceManifest({ kind: "thread", tenantId: "acme", id: "t1" });
        throw new Error("the store is down");
      },
    });
    const answer = await asAdmin("/erase", {
      selection: { tenantId: "acme", ownerId: "u" },
      streamProvenance: true,
    });
    const lines = String(answer.body.data).trim().split("\n");
    expect(JSON.parse(lines.at(-1) ?? "")).toEqual({
      kind: "error",
      code: "control.stream-failed",
      mayHaveRun: true,
    });
    expect(await outcomeOf()).toMatchObject({ outcome: "failed", mayHaveRun: true });
  });

  it("tells the host of the error itself", async () => {
    const told: unknown[] = [];
    const error = new Error("db password");
    fake.outcomes.set("cancel", error);
    await served.stop();
    served = await serve(fake, { onError: (one) => told.push(one) });
    await asAdmin("/threads/t1/cancel");
    expect(told).toEqual([error]);
  });
});

describe("#1626 G9: the outcome says what became of the change", () => {
  it("an answer JSON cannot hold: the change ran, and the client is told it may have", async () => {
    fake.outcomes.set("resume", { output: 1n });
    const answer = await asAdmin("/pauses/p1/answer", { reply: "yes" });
    expect([answer.status, answer.body.error]).toEqual([
      500,
      { code: "control.failed", message: MAY_HAVE_RUN, mayHaveRun: true },
    ]);
    expect(await outcomeOf()).toMatchObject({ outcome: "failed", mayHaveRun: true, status: 500 });
  });

  it.each([
    ["blocked-by-undo", {}],
    ["running", { streamProvenance: true }],
    ["completed", {}],
  ])("an erasure that is %s %j says so", async (status, options) => {
    fake.outcomes.set("eraseData", { jobId: "j1", status });
    await asAdmin("/erase", { selection: { tenantId: "acme", ownerId: "u" }, ...options });
    expect(await outcomeOf()).toMatchObject({ outcome: "succeeded", result: status });
  });

  it.each([true, false])(
    "#1850: a cancel answers whether the undo is still pending: %s",
    async (isUndoPending) => {
      fake.outcomes.set("cancel", { cancelled: true, isUndoPending });
      const answer = await asAdmin("/threads/t1/cancel");
      expect(answer).toMatchObject({
        status: 200,
        body: { ok: true, data: { cancelled: true, isUndoPending } },
      });
    },
  );

  it("a cancelled erasure says what its job is", async () => {
    fake.outcomes.set("erasureStatus", { jobId: "j1", selector: { tenantId: "acme" } });
    fake.outcomes.set("cancelErasure", { jobId: "j1", status: "cancelled" });
    await asAdmin("/erase/j1/cancel");
    expect(await outcomeOf()).toMatchObject({ outcome: "succeeded", result: "cancelled" });
  });

  it.each(["lift", "cancel"])(
    "a bulk %s whose items all failed says that none changed",
    async (verb) => {
      const output = { dryRun: false, matched: 3, changed: 0, hasMore: false, items: [] };
      fake.outcomes.set(verb === "lift" ? "liftHold" : "cancelHeld", output);
      await asAdmin(`/holds/${verb}`, { all: true });
      expect(await outcomeOf()).toMatchObject({ outcome: "succeeded", matched: 3, changed: 0 });
    },
  );
});

describe("#1626 G10: what a steer and an interrupt were asked for", () => {
  it.each([
    ["/threads/t1/steer", { instruction: "go", unpause: true }, { unpause: true }],
    ["/threads/t1/stop", { mode: "immediate" }, { mode: "immediate" }],
    ["/threads/t1/pause", { mode: "after-step" }, { mode: "after-step" }],
  ])("%s %j", async (path, body, said) => {
    await asAdmin(path, body);
    expect(await outcomeOf()).toMatchObject({ threadId: "t1", ...said });
  });
});
