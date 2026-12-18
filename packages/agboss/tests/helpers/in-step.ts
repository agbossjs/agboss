import { runInFrame, type FrameSpec } from "../../src/flow/context/frame.js";
import { asFixture } from "./as-fixture.js";

/** `work` in a frame of a step, as a run has one around every tool and action call. */
export const inStep = <T>(work: () => Promise<T> | T): Promise<T> =>
  runInFrame(
    {
      execution: asFixture<FrameSpec["execution"]>({ signal: new AbortController().signal }),
      step: asFixture<FrameSpec["step"]>({ nodeId: "agent" }),
      services: asFixture<FrameSpec["services"]>({}),
    },
    async () => work(),
  );
