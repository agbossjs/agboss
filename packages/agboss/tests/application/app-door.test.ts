import { describe, expect, it } from "vitest";
import { inRunOnce } from "../../src/app/idempotency-scope.js";
import type { AnyTenantApp } from "../../src/app/types.js";
import { throughTheDoor } from "../../src/application/app-door.js";
import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { IdempotencyError } from "../../src/index.js";
import { asFixture } from "../helpers/as-fixture.js";

/** #1894: the one door of the application, method by method. */

const LET_THROUGH = [
  "auditLogOf",
  "checkLiveness",
  "checkReadiness",
  "close",
  "erasureStatus",
  "executionExpectations",
  "exportLiveSnapshots",
  "flushLogs",
  "getExecution",
  "getStatusHistory",
  "listExecutions",
  "listHeld",
  "listPauses",
  "listSchedules",
  "outboundCallsOf",
  "pendingOutboundCallsOf",
  "readClusterDemand",
];
const REFUSED = [
  "activateBuild",
  "cancel",
  "cancelErasure",
  "cancelHeld",
  "enqueue",
  "enqueueResume",
  "eraseData",
  "execute",
  "fork",
  "liftHold",
  "pause",
  "pauseSchedule",
  "reassignPause",
  "readmitTenant",
  "recordFeedback",
  "resume",
  "resumeSchedule",
  "setPauseTimeout",
  "settleOutboundCall",
  "simulate",
  "steer",
  "stop",
  "triggerScheduleNow",
  "unpause",
];

type Method = (...given: unknown[]) => Promise<unknown>;

/** An application whose every method answers its name and what it was given, and its door. */
function doored() {
  const called: string[] = [];
  const methods = [...LET_THROUGH, ...REFUSED].map((name): [string, Method] => [
    name,
    (...given) => {
      called.push(name);
      return Promise.resolve([name, ...given]);
    },
  ]);
  const app = throughTheDoor(asFixture<AnyTenantApp>(Object.fromEntries(methods)));
  return { called, call: app };
}

describe("#1894 the application's door", () => {
  it.each(REFUSED)(
    "app.%s is refused inside runOnce, before the application is asked",
    async (name) => {
      const { called, call } = doored();
      const method = Reflect.get(call, name) as Method;

      await expect(inRunOnce("book", () => method("given"))).rejects.toSatisfy(
        (error) =>
          error instanceof IdempotencyError.ExternalCallInTransaction &&
          error.message.startsWith(`app.${name} inside runOnce "book": `) &&
          error.message.endsWith("make the call after runOnce, or in a step of its own"),
      );
      expect(called).toEqual([]);
      expect(await method("given")).toEqual([name, "given"]);
    },
  );

  it.each(LET_THROUGH)("app.%s is let through inside runOnce", async (name) => {
    const { call } = doored();

    expect(await inRunOnce("book", () => (Reflect.get(call, name) as Method)("given"))).toEqual([
      name,
      "given",
    ]);
  });

  it("app.resolve, app.hasTool and app.watchExecution are handed on as they are", () => {
    const direct = { resolve: () => "one", hasTool: () => true, watchExecution: () => "events" };

    expect(throughTheDoor(asFixture<AnyTenantApp>(direct))).toMatchObject(direct);
  });

  it("names app.<method> when a refused method is called inside an undo re-run frame", async () => {
    const { called, call } = doored();
    const frame = asFixture<FrameSpec>({
      execution: {
        executionId: "root-1",
        threadId: "t-1",
        tenant: { tenantId: "acme" },
        signal: new AbortController().signal,
        lease: {
          scopeKey: "acme:root-1",
          tenantId: "acme",
          leaseExecutionId: "root-1",
          token: 1,
        },
      },
      step: {
        nodeId: "pay",
        visitNumber: 1,
        copyNumber: 1,
        idempotencyKey: "k-1",
        isForUndo: true,
      },
      whole: new AbortController().signal,
      services: {},
    });

    await expect(runInFrame(frame, () => call.cancel("t-1"))).rejects.toSatisfy(
      (error) => error instanceof Error && error.message.includes("app.cancel"),
    );
    expect(called).toEqual([]);
  });
});
