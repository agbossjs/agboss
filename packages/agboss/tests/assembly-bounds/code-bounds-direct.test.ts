/**
 * #1462 — the bound of the code a read-only component runs, each part on its own: the site, the race against the
 * clock, a pause target's hooks, a channel selector, and what a judge's failure becomes.
 */
import { describe, expect, it, vi } from "vitest";
import { ChannelSelector } from "../../src/channels/channel-selector.js";
import { ExternalTask } from "../../src/channels/pause-targets.js";
import type { Class } from "../../src/components/injection.js";
import { hookOf, selectOf } from "../../src/components/pause-code.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { judgeFailureOf } from "../../src/graph/agent-loop/judge-failure.js";
import { boundedCode, codeSite } from "../../src/infrastructure/code-timeout.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, ms, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const untypedSelector =
  asFixture<(options: object) => <TClass extends Class>(cls: TClass) => TClass>(ChannelSelector);

/** A clock that keeps the signal each sleep was given. */
class WatchedClock extends VirtualClock {
  readonly signals: AbortSignal[] = [];
  override sleep(delay: Parameters<VirtualClock["sleep"]>[0], signal?: AbortSignal): Promise<void> {
    if (signal !== undefined) this.signals.push(signal);
    return super.sleep(delay, signal);
  }
}

describe("the site of a component's code", () => {
  it("is its name and kind, with the cascade's bound, and the component's own timeout over it", () => {
    const clock = new VirtualClock();
    expect(codeSite("n", "router", {})).toStrictEqual({ name: "n", kind: "router" });
    expect(codeSite("n", "router", { timeout: seconds(5), clock })).toStrictEqual({
      name: "n",
      kind: "router",
      timeout: seconds(5),
      clock,
    });
    expect(codeSite("n", "judge", { timeout: seconds(5), clock }, seconds(2))).toStrictEqual({
      name: "n",
      kind: "judge",
      timeout: seconds(2),
      clock,
    });
    expect(codeSite("n", "judge", {}, seconds(2))).toStrictEqual({
      name: "n",
      kind: "judge",
      timeout: seconds(2),
    });
  });
});

describe("the code against its bound", () => {
  it("gives the result of work that is in time, a value or a promise, and fails with its error", async () => {
    const clock = new WatchedClock();
    const site = codeSite("n", "router", { timeout: seconds(5), clock });
    expect(await boundedCode(site, ComponentKind.Router, () => "now")).toBe("now");
    expect(await boundedCode(site, ComponentKind.Router, () => Promise.resolve("later"))).toBe(
      "later",
    );
    await expect(
      boundedCode(site, ComponentKind.Router, () => Promise.reject(new Error("broke"))),
    ).rejects.toThrow("broke");
  });

  it("releases its timer once the work is done, in time or not", async () => {
    const clock = new WatchedClock();
    const site = codeSite("n", "router", { timeout: seconds(5), clock });
    await boundedCode(site, ComponentKind.Router, () => 1);
    await expect(
      boundedCode(site, ComponentKind.Router, () => Promise.reject(new Error("x"))),
    ).rejects.toThrow();
    expect(clock.signals).toHaveLength(2);
    expect(clock.signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("fails with StepError.CodeTimeout the moment the time is up, naming the code in these words", async () => {
    const clock = new WatchedClock();
    const site = codeSite("slow-router", "router", { timeout: seconds(5), clock });
    const pending = boundedCode(
      site,
      ComponentKind.Router,
      () => new Promise<never>(() => undefined),
    );
    const failed = pending.then(
      () => undefined,
      (error: unknown) => error as StepError.CodeTimeout,
    );
    await clock.advance(seconds(4));
    await clock.advance(seconds(2));
    const error = await failed;
    expect(error).toBeInstanceOf(StepError.CodeTimeout);
    expect(error).toMatchObject({
      codeName: "slow-router",
      codeKind: "router",
      timeout: seconds(5),
      message: expect.stringContaining('The router "slow-router" ran past its timeout of 5000 ms'),
    });
  });

  it("applies no bound where the site has no timeout or no clock", async () => {
    const clock = new WatchedClock();
    const late = () => clock.sleep(seconds(50)).then(() => "done");
    const noTimeout = boundedCode(codeSite("n", "router", { clock }), ComponentKind.Router, late);
    await clock.advance(seconds(1000));
    expect(await noTimeout).toBe("done");
    expect(clock.signals).toEqual([]);
    expect(
      await boundedCode(
        codeSite("n", "router", { timeout: seconds(5) }),
        ComponentKind.Router,
        () => "x",
      ),
    ).toBe("x");
    expect(await boundedCode({ name: "n", kind: "router" }, ComponentKind.Router, () => "y")).toBe(
      "y",
    );
  });
});

@ExternalTask({
  name: "pause-code-task-external-task",
  description: "A task",
  input: WorkflowStartTextDto,
  output: WorkflowFinishTextDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(1),
})
class Task {
  hook(ctx: string): string {
    return `${ctx}!${String(this === holder)}`;
  }
  slow(): Promise<never> {
    return new Promise<never>(() => undefined);
  }
  plain = 5;
}
const holder = new Task();

describe("the hooks of a pause target", () => {
  it("is nothing for a hook the target does not have or one that is no function", () => {
    const bound = {};
    expect(hookOf(Task, holder, "missing" as never, bound)).toBeUndefined();
    expect(hookOf(Task, holder, "plain" as never, bound)).toBeUndefined();
    expect(hookOf(Task, holder, "constructor" as never, bound)).toBeTypeOf("function");
  });

  it("runs the hook on the target's instance with the context it is given", async () => {
    const run = hookOf(Task, holder, "hook" as never, {});
    expect(await run?.("ctx" as never)).toBe("ctx!true");
  });

  it("fails as CodeTimeout of a pause hook, named by the target, when it runs past the bound", async () => {
    const clock = new WatchedClock();
    const run = hookOf(Task, holder, "slow" as never, { timeout: seconds(3), clock });
    const failed = run?.(undefined as never).then(
      () => undefined,
      (error: unknown) => error as StepError.CodeTimeout,
    );
    await clock.advance(seconds(4));
    expect(await failed).toMatchObject({
      codeName: "pause-code-task-external-task",
      codeKind: "pause-hook",
      timeout: seconds(3),
    });
  });
});

@untypedSelector({ name: "named-channel-selector", target: Task, timeout: seconds(1) })
class NamedSelector {
  selectChannel(ctx: unknown): unknown {
    return { picked: ctx };
  }
  stuck = true;
}
class BareSelector {
  selectChannel(): Promise<never> {
    return new Promise<never>(() => undefined);
  }
}

describe("the channel selector of a pause target", () => {
  it("picks through the instance the application holds, with the context", async () => {
    const instance = new NamedSelector();
    const pick = selectOf(
      NamedSelector,
      (cls) => (cls === NamedSelector ? instance : undefined),
      {},
    );
    expect(await pick("ctx" as never)).toEqual({ picked: "ctx" });
  });

  it("is bounded by its own timeout over the cascade's, under its own name", async () => {
    const clock = new WatchedClock();
    class Hung extends NamedSelector {
      override selectChannel(): never {
        return new Promise<never>(() => undefined) as never;
      }
    }
    const hung = new Hung();
    const pick = selectOf(NamedSelector, () => hung, { timeout: seconds(60), clock });
    const failed = pick(undefined as never).then(
      () => undefined,
      (error: unknown) => error as StepError.CodeTimeout,
    );
    await clock.advance(seconds(2));
    expect(await failed).toMatchObject({
      codeName: "named-channel-selector",
      codeKind: "channel-selector",
      timeout: seconds(1),
    });
  });

  it("is named by its class and bounded by the cascade's where it is no decorated selector", async () => {
    const clock = new WatchedClock();
    const bare = new BareSelector();
    const pick = selectOf(BareSelector, () => bare, { timeout: ms(800), clock });
    const failed = pick(undefined as never).then(
      () => undefined,
      (error: unknown) => error as StepError.CodeTimeout,
    );
    await clock.advance(seconds(1));
    expect(await failed).toMatchObject({
      codeName: "BareSelector",
      codeKind: "channel-selector",
      timeout: ms(800),
    });
  });
});

describe("what a judge's failure fails its agent's step with", () => {
  const usage = [{ costUsd: 1 }] as never;

  it("is a budget limit or a code timeout as it is, and any other error a step error of the agent", () => {
    const budget = Object.create(LimitError.Budget.prototype) as Error;
    const timeout = Object.create(StepError.CodeTimeout.prototype) as Error;
    expect(judgeFailureOf("a-agent", usage, budget)).toBe(budget);
    expect(judgeFailureOf("a-agent", usage, timeout)).toBe(timeout);
    const cause = new Error("judge broke");
    const failure = judgeFailureOf("a-agent", usage, cause) as StepError.Agent;
    expect(failure).toBeInstanceOf(StepError.Agent);
    expect(failure.cause).toBe(cause);
    expect(failure).toMatchObject({ agent: "a-agent", usage: [{ costUsd: 1 }] });
    expect(asFixture<{ usage: unknown[] }>(failure).usage).not.toBe(usage);
  });
  it("reports judged usage to the active frame only for a code timeout", async () => {
    const judged = [{ costUsd: 2 }] as never;
    const budget = Object.create(LimitError.Budget.prototype) as Error;
    const timeout = Object.create(StepError.CodeTimeout.prototype) as Error;
    const cause = new Error("judge broke");
    const reportUsage = vi.fn();
    const frame = {
      execution: { executionId: "e-1", signal: new AbortController().signal },
      step: { component: "a-agent" },
      services: { reportUsage },
    } as never;

    await runInFrame(frame, () => {
      judgeFailureOf("a-agent", usage, budget, judged);
      judgeFailureOf("a-agent", usage, cause, judged);
      expect(reportUsage).not.toHaveBeenCalled();
      judgeFailureOf("a-agent", usage, timeout, judged);
      return Promise.resolve();
    });

    expect(reportUsage).toHaveBeenCalledExactlyOnceWith({ costUsd: 2 });
  });
});
