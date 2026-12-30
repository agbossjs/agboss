/**
 * #1609 — what an ask about a tool call hands on: its pause keeps its own A2A calls and those an earlier ask of the step took
 * back, never a call the step made elsewhere, which nobody would take back; and its spend goes to the step under its final name.
 */
import { describe, expect, it } from "vitest";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../../src/finops/usage.js";
import { keepingNamedSpend } from "../../../src/finops/report-to-frame.js";
import { runInFrame } from "../../../src/flow/context/frame.js";
import type { FrameServices } from "../../../src/flow/context/frame-services.js";
import type { A2ACallRecord } from "../../../src/flow/runtime/a2a-calls.js";
import { remoteCallServicesOf } from "../../../src/graph/agent-loop/ask-calls.js";
import { usd } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { testFrame } from "../../helpers/frame.js";

const callOf = (idempotencyKey: string): A2ACallRecord =>
  asFixture<A2ACallRecord>({ agent: "pager-agent", step: { idempotencyKey } });

const inStep = <T>(services: FrameServices, work: () => Promise<T>): Promise<T> =>
  runInFrame({ ...testFrame(), services }, work);

const PAID: UsageRecord = {
  ...ZERO_USAGE,
  provider: "test-provider",
  caller: "billing:pay",
  model: "m",
  costUsd: usd(1),
  costSource: CostSource.Api,
};

describe("#1609: the A2A calls the pause of an ask keeps", () => {
  it("are those of an earlier ask and its own, not the step's other ones", async () => {
    const earlier = callOf("an earlier ask");
    const own = callOf("this ask");
    const steps = callOf(testFrame().step.idempotencyKey);
    const made: A2ACallRecord[] = [];

    const services = await inStep({ a2aCallsMade: () => [steps, earlier] }, () =>
      Promise.resolve(remoteCallServicesOf(made)),
    );
    services.recordA2ACall?.(own);

    expect(services.a2aCallsMade?.()).toEqual([earlier, own]);
    expect(made).toEqual([own]);
  });

  it("are its own alone where the step keeps none", () => {
    expect(remoteCallServicesOf([callOf("this ask")]).a2aCallsMade?.()).toEqual([
      callOf("this ask"),
    ]);
  });
});

describe("#1609: the spend of an ask that failed", () => {
  const failing = () =>
    keepingNamedSpend(
      () => [PAID],
      () => Promise.reject(new Error("closed")),
    );

  it("goes to the step as named, once", async () => {
    const named: UsageRecord[] = [];
    const renamed: UsageRecord[] = [];
    const services: FrameServices = {
      reportNamedUsage: (record) => void named.push(record),
      reportUsage: (record) => void renamed.push(record),
    };

    await expect(inStep(services, failing)).rejects.toThrow("closed");

    expect(named).toEqual([PAID]);
    expect(renamed).toEqual([]);
  });

  it("goes to the one report a frame has when that takes no names, and nowhere outside a frame", async () => {
    const reported: UsageRecord[] = [];

    await expect(
      inStep({ reportUsage: (record) => void reported.push(record) }, failing),
    ).rejects.toThrow("closed");
    await expect(failing()).rejects.toThrow("closed");

    expect(reported).toEqual([PAID]);
  });
});
