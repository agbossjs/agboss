/**
 * An erasure of a live tree cancels it first, and a cancel waits for a running step whose late
 * write may be a payment that is still owed. While the body is open the request is not Completed
 * and names the execution it waits for; once the body returns it completes by itself without a
 * second request, leaving nothing of the owner (including the late result). On both stores.
 */
import { afterAll, beforeAll, describe, expect, vi } from "vitest";
import { EraseStatus } from "../../src/app/erase-types.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  ExecutionContext,
  ExecutionHistoryRepository,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith } from "../../src/testing/index.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { erasedOn } from "../helpers/erased.js";
import { execute, onStart } from "../helpers/flow.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";

/** The body at work: open until the test closes it, whatever its signal says. */
const body = {
  isOpen: false,
  signal: undefined as AbortSignal | undefined,
  close: (): void => undefined,
};

class DoneDto {
  @Text({ prompt: "x" })
  text!: string;
}

@Action({
  name: "deaf-action",
  description: "Ignores its signal",
  effect: "at-least-once",
  reason: "a test double",
  timeout: hours(1),
  input: { message: WorkflowStartTextDto },
  output: DoneDto,
  deps: [ExecutionContext],
})
class DeafAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(): Promise<DoneDto> {
    body.isOpen = true;
    body.signal = this.executionContext.signal;
    await new Promise<void>((resolve) => {
      body.close = resolve;
    });
    body.isOpen = false;
    return { text: "late-owner-result" };
  }
}

@WorkflowStart({ name: "deaf-workflow-start", description: "x", input: WorkflowStartTextDto })
class DeafStart {}

@WorkflowFinish({ name: "deaf-workflow-finish", description: "x", output: DoneDto })
class DeafFinish {}

@Workflow({
  name: "deaf-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(DeafStart).toAction(DeafAction).toFinish(DeafFinish)],
})
class DeafWorkflow {}

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "running-body-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "running-body-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

describe.each(["memory", "sqlite"] as const)(
  "an erasure waiting for a body that ignores its signal (%s)",
  (store) => {
    testWith(sealedJobSearchApplication(store, [DeafWorkflow]), { storage: "listed" })(
      "waits while the body is open, then completes by itself with nothing of the owner left",
      async ({ app, clock }) => {
        const run = execute(
          app,
          DeafStart,
          { text: "x" },
          { threadId: "t-1", ownerId: "ann" },
        ).catch((error: unknown) => error);
        await vi.waitUntil(() => body.isOpen);
        const report = await erasedOn(app, { ownerId: "ann" });

        try {
          expect(report).toMatchObject({
            status: EraseStatus.BlockedByUndo,
            unfinishedUndo: ["execution-1"],
          });
          expect(body.signal?.aborted).toBe(true);
          expect(body.isOpen).toBe(true);
        } finally {
          body.close();
          await run;
        }

        // Advance recovery sweeps and holder-lease expiry margin WITHOUT calling erase again.
        await clock.advance(seconds(90));
        for (let i = 0; i < 6; i += 1) await clock.advance(SWEEP_EVERY);
        const finalReport = await app.erasureStatus(report.jobId);
        expect(finalReport).toMatchObject({
          status: EraseStatus.Completed,
          unfinishedUndo: [],
        });

        const history = await app
          .resolve(ExecutionHistoryRepository)
          .findByTenantIdAndExecutionId("default", "execution-1");
        expect(JSON.stringify(history ?? null)).not.toContain("late-owner-result");
        expect(JSON.stringify(history ?? null)).not.toContain('"ann"');
      },
    );
  },
);
