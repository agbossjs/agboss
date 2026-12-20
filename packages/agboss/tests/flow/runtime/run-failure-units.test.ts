/**
 * #1700 — the failure a run had before an `Immediate` pause aborted it (`run-failure.ts`): each node's
 * rejection is kept by its run while the run's signal is not aborted, the first one only; a run that
 * the pause aborted reads it back as what it ends with — a plain failure only.
 */
import { describe, expect, it } from "vitest";
import { GraphInterrupt } from "../../../src/langchain-adapter/graph.js";
import { newRunContext, type RunContext } from "../../../src/core/run-context.js";
import { ApplicationStoppingError, ExecutionCancelledError } from "../../../src/core/errors.js";
import { ExecutionPausedError } from "../../../src/app/lease-stopped.js";
import { RequiredInputMissingError } from "../../../src/flow/runtime/hold-errors.js";
import {
  failureBeforePauseIn,
  failureBeforePauseOf,
  failureNoted,
  noteNodeFailure,
} from "../../../src/flow/runtime/run-failure.js";

const RUN_ID = "run-1700";

/** A run's config: its run context under `configurable.run`. */
function runOf(signal = new AbortController().signal): {
  readonly run: RunContext;
  readonly config: { readonly configurable: { readonly run: RunContext } };
} {
  const run = newRunContext({ runId: RUN_ID, signal });
  return { run, config: { configurable: { run } } };
}

const pause = (): ExecutionPausedError => new ExecutionPausedError();

describe("#1700 noteNodeFailure: a node's rejection, kept by its run", () => {
  it("#1700 the first rejection before the abort is what a pause-aborted run ends with", () => {
    const { config } = runOf();
    const first = new Error("declined");

    noteNodeFailure(config, RUN_ID, first);
    noteNodeFailure(config, RUN_ID, new Error("a sibling, later"));

    expect(failureBeforePauseOf(config, RUN_ID, pause())).toBe(first);
  });

  it("#1700 a rejection after the run's signal was aborted is the abort's doing: not kept", () => {
    const controller = new AbortController();
    const { config } = runOf(controller.signal);
    controller.abort(pause());

    noteNodeFailure(config, RUN_ID, new Error("declined after the abort"));

    expect(failureBeforePauseOf(config, RUN_ID, pause())).toBeUndefined();
  });

  it("#1700 a graph interrupt (a pause asked by a step) is no failure: not kept, a later failure is", () => {
    const { config } = runOf();
    const failure = new Error("declined");

    noteNodeFailure(config, RUN_ID, new GraphInterrupt([]));
    noteNodeFailure(config, RUN_ID, failure);

    expect(failureBeforePauseOf(config, RUN_ID, pause())).toBe(failure);
  });

  it("#1700 each run keeps its own: another run (a child's context) reads nothing of it", () => {
    const { config } = runOf();
    const other = runOf();
    noteNodeFailure(config, RUN_ID, new Error("declined"));

    expect(failureBeforePauseOf(other.config, RUN_ID, pause())).toBeUndefined();
  });

  it("#1700 a config without a run context keeps nothing a run can read", () => {
    noteNodeFailure(undefined, RUN_ID, new Error("declined"));

    expect(failureBeforePauseOf(undefined, RUN_ID, pause())).toBeUndefined();
    expect(
      failureBeforePauseOf({ configurable: { run: "not a run" } }, RUN_ID, pause()),
    ).toBeUndefined();
    expect(failureBeforePauseOf({ configurable: { run: null } }, RUN_ID, pause())).toBeUndefined();
  });
});

describe("#1700 failureBeforePauseOf: what a run that rejected with `error` ends with", () => {
  it("#1700 only a pause gives way to the failure: any other error is the run's own end", () => {
    const { config } = runOf();
    const declined = new Error("declined");
    noteNodeFailure(config, RUN_ID, declined);

    expect(failureBeforePauseOf(config, RUN_ID, new ExecutionCancelledError())).toBeUndefined();
    expect(failureBeforePauseOf(config, RUN_ID, new Error("other"))).toBeUndefined();
    // a pause behind another error (its cause) is the pause too
    expect(failureBeforePauseOf(config, RUN_ID, new Error("wrapped", { cause: pause() }))).toBe(
      declined,
    );
  });

  it("#1700 a run with no failure before the pause stays paused", () => {
    expect(failureBeforePauseOf(runOf().config, RUN_ID, pause())).toBeUndefined();
  });

  it.each([
    ["a cancel", () => new ExecutionCancelledError()],
    ["a hand-over", () => new ApplicationStoppingError({ message: "stopping" })],
    [
      "the framework's hold",
      () => new RequiredInputMissingError({ node: "n", field: "f", producers: [] }),
    ],
    ["a pause of its own", () => pause()],
  ])("#1700 %s kept first is no failure: the run stays as the pause left it", (_, made) => {
    const { config } = runOf();
    noteNodeFailure(config, RUN_ID, made());

    expect(failureBeforePauseOf(config, RUN_ID, pause())).toBeUndefined();
  });
});

describe("#1700 failureNoted: a graph node whose rejection is kept", () => {
  const state = { runId: RUN_ID };

  it("#1700 a node that returns is passed through, nothing kept", async () => {
    const { config } = runOf();
    const update = { path: ["a"] };

    await expect(failureNoted(() => Promise.resolve(update))(state, config)).resolves.toBe(update);
    expect(failureBeforePauseOf(config, RUN_ID, pause())).toBeUndefined();
  });

  it("#1700 a node that rejects rejects the same, its failure kept for the run", async () => {
    const { config } = runOf();
    const declined = new Error("declined");

    await expect(failureNoted(() => Promise.reject(declined))(state, config)).rejects.toBe(
      declined,
    );
    expect(failureBeforePauseOf(config, RUN_ID, pause())).toBe(declined);
  });
});

describe("#1700 failureBeforePauseIn: a caller that holds the run (a queued child's worker)", () => {
  it("#1700 the run's failure only when the caller found the pause; none otherwise", () => {
    const { run, config } = runOf();
    const declined = new Error("declined");
    noteNodeFailure(config, RUN_ID, declined);

    expect(failureBeforePauseIn(run, true)).toBe(declined);
    expect(failureBeforePauseIn(run, false)).toBeUndefined();
    expect(failureBeforePauseIn({}, true)).toBeUndefined();
  });
});
