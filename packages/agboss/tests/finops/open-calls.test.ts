/**
 * #1872: the calls a component's code leaves under way when its run ends — each one of unknown cost in the step, its
 * price, when it answers after all, in the budgets' ledger alone.
 */
import { describe, expect, it } from "vitest";
import { CostSource, ZERO_USAGE, type UsageRecord } from "../../src/finops/usage.js";
import { billed, keepingIn, trackedCall, withOpenCalls } from "../../src/finops/open-calls.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { usd } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";

const CALL = { caller: "judge:late", model: "m", provider: "p" };
const paid: UsageRecord = {
  ...ZERO_USAGE,
  ...CALL,
  costUsd: usd(2),
  costSource: CostSource.Api,
};
const unknown = { ...paid, costUsd: 0, costSource: CostSource.Unknown };

/** An answer the test gives when it wants. */
function answer() {
  let give: () => void = () => undefined;
  const given = new Promise<void>((resolve) => (give = resolve));
  return { given, give };
}

/** `work` in a step's frame: what the step was told, and what was counted in the budgets. */
async function inStep<T>(work: () => Promise<T>, hasTally = true) {
  const told: UsageRecord[] = [];
  const tallied: UsageRecord[] = [];
  const late: UsageRecord[] = [];
  const counted = (record: UsageRecord, isLate = false): UsageRecord => {
    (isLate ? late : tallied).push(record);
    return { ...record, provider: "as counted" };
  };
  const services = {
    reportUsage: (record: UsageRecord) => void told.push(record),
    ...(hasTally ? { tally: counted } : {}),
  };
  const ended = await runInFrame({ ...testFrame(), services }, work);
  return { told, tallied, late, ended };
}

describe("#1872: the calls a run leaves under way", () => {
  it("an answered call is counted at once, and its run's to keep as counted; the step is told nothing", async () => {
    const spent: UsageRecord[] = [];
    const { told, tallied, ended } = await inStep(() =>
      withOpenCalls(() =>
        trackedCall(CALL, () => {
          keepingIn(spent)([paid]);
          return Promise.resolve("an answer");
        }),
      ),
    );

    expect(ended).toBe("an answer");
    expect(tallied).toEqual([paid]);
    expect(spent).toEqual([{ ...paid, provider: "as counted" }]);
    expect(told).toEqual([]);
  });

  it("a call that failed is not under way", async () => {
    const { told } = await inStep(() =>
      withOpenCalls(() =>
        trackedCall(CALL, () => Promise.reject(new Error("down"))).catch(() => undefined),
      ),
    );

    expect(told).toEqual([]);
  });

  it.each([
    ["ended", () => Promise.resolve()],
    ["failed", () => Promise.reject(new Error("past its timeout"))],
  ])(
    "a run that %s before the answers: each call of unknown cost, its price late and once",
    async (_how, end) => {
      const spent: UsageRecord[] = [];
      const { given, give } = answer();
      let answered: Promise<unknown> = Promise.resolve();
      const ask = () =>
        trackedCall(CALL, async () => {
          await given;
          keepingIn(spent)([paid]);
        });
      const { told, tallied, late } = await inStep(() =>
        withOpenCalls(() => {
          answered = Promise.all([ask(), ask()]);
          return end();
        }).catch(() => undefined),
      );
      expect(told).toEqual([unknown, unknown]);
      expect(tallied).toEqual([]);

      give();
      await answered;

      // the closed step shows the calls already: their price is for the ledger alone
      expect(late).toEqual([paid, paid]);
      expect(tallied).toEqual([]);
      expect(told).toHaveLength(2);
      expect(spent).toEqual([]);
    },
  );

  it("a call of no provider is of none; a step with no tally is told the price", async () => {
    const { given, give } = answer();
    let answered: Promise<unknown> = Promise.resolve();
    const { told } = await inStep(
      () =>
        withOpenCalls(() => {
          answered = trackedCall({ caller: "judge:late", model: "m" }, async () => {
            await given;
            billed([paid], () => undefined);
          });
          return Promise.resolve();
        }),
      false,
    );
    expect(told).toEqual([{ ...unknown, provider: "(none)" }]);

    give();
    await answered;
    expect(told.at(-1)).toEqual(paid);
  });

  it("outside a run the call goes as it is, and its cost is the caller's", async () => {
    const spent: UsageRecord[] = [];
    await expect(trackedCall(CALL, () => Promise.resolve(1))).resolves.toBe(1);
    keepingIn(spent)([paid]);
    expect(spent).toEqual([paid]);
  });

  it("a late answer with no frame or no reportUsage does not throw", async () => {
    const { given, give } = answer();
    let answered: Promise<void> = Promise.resolve();
    await withOpenCalls(() => {
      answered = trackedCall(CALL, async () => {
        await given;
        billed([paid], () => undefined);
      });
      return Promise.resolve();
    });
    give();
    await expect(answered).resolves.toBeUndefined();

    const { given: given2, give: give2 } = answer();
    let answered2: Promise<void> = Promise.resolve();
    await runInFrame({ ...testFrame(), services: {} }, () =>
      withOpenCalls(() => {
        answered2 = trackedCall(CALL, async () => {
          await given2;
          billed([paid], () => undefined);
        });
        return Promise.resolve();
      }),
    );
    give2();
    await expect(answered2).resolves.toBeUndefined();
  });
});
