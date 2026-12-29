/**
 * #1609: what the published 0.1.3 left in a SQLite file is read, listed, resumed, recovered, cancelled and erased by this
 * release, and nothing that had left the process is done again. The files were written by 0.1.3 itself (`write-013.mjs`),
 * the process killed in the middle of a payment and of a step; every test opens a copy of its own, a day later.
 */
import { gunzipSync } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EraseStatus } from "../../../src/app/erase-types.js";
import type { AnyTenantApp } from "../../../src/app/types.js";
import type { Class } from "../../../src/components/injection.js";
import { builtApplicationOf } from "../../../src/application/create-app.js";
import { CostCategory } from "../../../src/finops/cost-category.js";
import { StoreClock, StoreTimeSource } from "../../../src/infrastructure/clock.js";
import { executionHistoryRecordOfJson } from "../../../src/infrastructure/stored-history.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { days, seconds } from "../../../src/units/index.js";
import { temporarySqlitePath } from "../contracts/store-kinds.js";
import {
  environmentAt,
  OrderStart,
  SealedApplication,
  ShopApplication,
  world,
} from "./fixtures/written-by-013/shop-013.application.js";
import written from "./fixtures/written-by-013/written-013.json" with { type: "json" };

type Name = keyof typeof written.ids;

const TENANT = "default";
const opened: AnyTenantApp[] = [];

/** `application` on a copy of a file of 0.1.3, a day after it was written. */
async function openedOn(application: Class, name: "shop-013" | "sealed-013") {
  const path = temporarySqlitePath();
  const packed = new URL(`./fixtures/written-by-013/${name}.sqlite.gz`, import.meta.url);
  writeFileSync(path, gunzipSync(readFileSync(packed)));
  const clock = new VirtualClock(new Date(new Date(written.writtenAt).getTime() + days(1)));
  const { app } = await builtApplicationOf(
    application,
    { handleSignals: false, processEnv: environmentAt(path) },
    {
      registersBuild: true,
      clock,
      storeClock: new StoreClock(StoreTimeSource.Test, clock),
      quiet: true,
    },
  );
  opened.push(app);
  return { app, clock };
}

const kept = (app: AnyTenantApp, name: Name) => app.getExecution(written.ids[name].executionId);
const answered = (app: AnyTenantApp, name: Name, decision: unknown) =>
  app.resume({ pauseId: written.ids[name].pauseId, decision });

/** What left this process for one order. */
const effectsOf = (name: Name) => world.effects.filter((effect) => effect.includes(name));

beforeEach(() => {
  world.effects.length = 0;
  world.resumes.length = 0;
});
afterEach(async () => {
  for (const app of opened.splice(0)) await app.close({ timeout: seconds(0) });
});

describe("#1609: a SQLite file the published 0.1.3 wrote", () => {
  it("every kept execution is read by its id and listed, a cost category 0.1.3 did not have at 0", async () => {
    const { app } = await openedOn(ShopApplication, "shop-013");

    const page = await app.listExecutions({ limit: 100 });
    const statuses = Object.fromEntries(page.items.map((each) => [each.threadId, each.status]));
    expect(statuses).toEqual({
      "paused-order": "paused",
      "declined-order": "paused",
      "frozen-order": "paused",
      "erased-order": "paused",
      "finished-order": "finished",
      "cancelled-order": "cancelled",
      "late-cancelled-order": "paused",
      "stopped-order": "stopped",
      "paused-tree": "paused",
      "paused-parcels": "paused",
      "paused-far": "paused",
      "failed-run": "failed",
      "lost-order": "running",
      "killed-order": "running",
      "killed-far": "running",
    });

    const finished = await kept(app, "finished-order");
    expect(finished?.spend.byCategory[CostCategory.ShadowExperiment]).toBe(0);
    expect(finished?.spend.byCategory[CostCategory.Tools]).toBe(0.25);
    expect(finished?.spend.byCategory[CostCategory.Agents]).toBeCloseTo(0.02);
    expect(finished?.spend.totalUsd).toBeCloseTo(0.27);
    expect(finished?.feedback).toMatchObject([{ score: 1, kind: "thumbs", comment: "in time" }]);
    expect(finished?.pauses).toMatchObject([
      { target: "ship-tool-approval", decision: { approved: true } },
    ]);
    const tree = await kept(app, "paused-tree");
    expect(tree?.children.map(({ workflow, status }) => [workflow.name, status])).toEqual([
      ["parcel-workflow", "finished"],
      ["broken-workflow", "failed"],
    ]);
    expect(world.effects).toEqual([]);
  });

  it("a finished child kept with no output is read with none, as 0.1.3 read it", async () => {
    const { app } = await openedOn(ShopApplication, "shop-013");
    const tree = await kept(app, "paused-tree");
    const [parcel] = tree?.children ?? [];
    const { output, ...bare } = JSON.parse(JSON.stringify(parcel)) as Record<string, unknown>;
    expect(output).toEqual({ text: "paused-tree" });

    const read = executionHistoryRecordOfJson({ ...tree, children: [bare] });

    expect(read.children[0]).toMatchObject({ status: "finished", output: undefined });
  });

  it("its paused runs go on from their answers: nothing that was paid or packed is done again", async () => {
    const { app } = await openedOn(ShopApplication, "shop-013");

    const open = await app.listPauses({ limit: 100 });
    expect(open.items).toHaveLength(8);

    expect((await answered(app, "paused-order", { approved: true })).status).toBe("finished");
    expect((await answered(app, "declined-order", { approved: false })).status).toBe("finished");
    expect((await app.unpause("frozen-order")).status).toBe("paused");
    expect((await answered(app, "frozen-order", { approved: true })).status).toBe("finished");
    const tree = await answered(app, "paused-tree", { text: "go on" });
    const parcels = await answered(app, "paused-parcels", { text: "go on" });
    const far = await answered(app, "paused-far", { text: "go on" });
    for (const { output } of [tree, parcels, far]) expect(output).toEqual({ text: "go on" });
    // the killed runs are recovered meanwhile: their own test
    const done = world.effects.filter((effect) => !/lost-|killed-/.test(effect));
    expect(done).toEqual(["ship paused-order", "ship frozen-order"]);
    await expect(answered(app, "finished-order", { approved: true })).rejects.toThrow();

    const record = await kept(app, "paused-order");
    expect(record).toMatchObject({ status: "finished", toolCalls: [{ status: "succeeded" }] });
    expect(record?.outboundCalls).toMatchObject([{ status: "completed", attempt: 1 }]);
    const again = await app.execute(OrderStart, { text: "next" } as never, {
      threadId: "finished-order",
    });
    expect(again.status).toBe("paused");
  });

  it("its killed runs are recovered: the pending payment is looked up, not sent again", async () => {
    const { app, clock } = await openedOn(ShopApplication, "shop-013");
    const pending = await app.pendingOutboundCallsOf({ tenantId: TENANT });
    expect(pending.calls).toMatchObject([{ name: "charge", status: "pending", attempt: 1 }]);

    const waiting = async (): Promise<number> =>
      (await app.listPauses({ limit: 100 })).items.filter(({ threadId }) =>
        ["lost-order", "killed-order", "killed-far"].includes(threadId),
      ).length;
    await vi.waitFor(
      async () => {
        await clock.advance(seconds(5));
        expect(await waiting()).toBe(3);
      },
      { timeout: 15_000, interval: 20 },
    );

    expect(new Set(world.resumes)).toEqual(new Set(["recovered"]));
    expect(world.effects.toSorted()).toEqual([
      "pack killed-far in pack-action",
      "pack killed-order in pack-action",
      "pack lost-order in pack-action",
    ]);
    expect((await app.pendingOutboundCallsOf({ tenantId: TENANT })).calls).toEqual([]);
  });

  it("a paused run is cancelled, its payment refunded once", async () => {
    const { app } = await openedOn(ShopApplication, "shop-013");

    await app.cancel("late-cancelled-order");
    await app.cancel("late-cancelled-order");

    expect(effectsOf("late-cancelled-order")).toEqual(["refund late-cancelled-order"]);
    expect(await kept(app, "late-cancelled-order")).toMatchObject({
      status: "cancelled",
      compensations: [{ status: "compensated" }],
    });
  });

  it("an owner's data is erased, and the other owners' stays", async () => {
    const { app, clock } = await openedOn(ShopApplication, "shop-013");
    const erasing = app.eraseData({ ownerId: "ann" });
    const report = { isThere: false };
    const over = (): void => {
      report.isThere = true;
    };
    void erasing.then(over, over);
    for (let second = 0; second < 900 && !report.isThere; second += 1)
      await clock.advance(seconds(1));

    expect(await erasing).toMatchObject({ status: EraseStatus.Completed, trees: { total: 1 } });
    expect(await kept(app, "erased-order")).toBeUndefined();
    await expect(answered(app, "erased-order", { approved: true })).rejects.toThrow();
    expect((await kept(app, "paused-order"))?.status).toBe("paused");
    // it rested at a pause: cancelled first, so its payment is refunded, once
    expect(effectsOf("erased-order")).toEqual(["refund erased-order"]);
  });

  it("under a piiSecret: the sealed checkpoint opens, and the tool gets the address behind its old token", async () => {
    const { app } = await openedOn(SealedApplication, "sealed-013");

    expect((await kept(app, "sealed-finished"))?.status).toBe("finished");
    expect((await answered(app, "sealed-paused", { approved: true })).status).toBe("finished");
    expect(world.effects).toEqual(["ship ann@example.com"]);
    expect(JSON.stringify(await kept(app, "sealed-paused"))).not.toContain("ann@example.com");
  });
});
