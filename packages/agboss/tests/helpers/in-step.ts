import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { testExecutionContext } from "../../src/testing/execution-context.js";
import { asFixture } from "./as-fixture.js";

/** `work` in a frame of a step, as a run has one around every tool and action call. */
export const inStep = <T>(
  work: () => Promise<T> | T,
  more: {
    readonly step?: object;
    readonly execution?: object;
    readonly services?: object;
  } = {},
): Promise<T> =>
  runInFrame(
    {
      execution: asFixture<FrameSpec["execution"]>({
        signal: new AbortController().signal,
        tenant: testExecutionContext().tenant,
        ...more.execution,
      }),
      step: asFixture<FrameSpec["step"]>({
        nodeId: "agent",
        idempotencyKey: "execution-1:agent:1",
        ...more.step,
      }),
      services: asFixture<FrameSpec["services"]>({ ...more.services }),
    },
    async () => work(),
  );
