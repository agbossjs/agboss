import { runInFrame } from "../../src/flow/context/frame.js";
import { asFixture } from "./as-fixture.js";

/** `work` in a frame of a step, as a run has one around every tool and action call. */
export const inStep = <T>(work: () => T): T =>
  runInFrame(
    {
      execution: asFixture({ signal: new AbortController().signal }),
      step: asFixture({ nodeId: "agent" }),
      services: asFixture({}),
    },
    work,
  );
