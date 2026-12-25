/**
 * #1860: the undo of a queued child belongs to its tree, whoever runs it. After a cancel the root's holder undoes the child's steps; its
 * undo read itself as a root, so its outbound calls were kept under the child's id: not listed with the tree, not in its record, and
 * written after the tree's data was erased.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  ExecutionHistoryRepository,
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../../src/index.js";
import { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import type { Milliseconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  outbound,
  PAYER,
  resetOutbound,
  undoApplicationOf,
  type UndoPart,
} from "./fixtures/undo-outbound.fixture.js";
import { erasedOn } from "../helpers/erased.js";

sqliteFilePerTest();
beforeEach(resetOutbound);

const THREAD = "t-undo";
const OWNER = "u-undo";
const TREE = { tenantId: "default", rootExecutionId: "execution-1" };

/** The names of the calls about the money: a handled failure tells the shop as well. */
const paid = (calls: readonly { readonly name: string }[] | undefined): readonly string[] =>
  (calls ?? []).map((call) => call.name).filter((name) => name !== "notice");

/** Every call kept of the run, under whichever root: the root's and its descendants' ids. */
const everyCallOf = async (app: TestApp): Promise<readonly OutboundCallRecord[]> => {
  const calls = app.resolve(OutboundCallRepository);
  const ids = ["execution-1", "execution-2", "execution-3"];
  const found = await Promise.all(
    ids.map((id) => calls.findAllByTenantIdAndRootExecutionId("default", id)),
  );
  return found.flat();
};

/** How each part ends: cancelled once its charge was made, by its own failing step, or finished past a handled failure. */
const ENDS = {
  root: "cancelled",
  child: "cancelled",
  far: "cancelled",
  farther: "cancelled",
  finished: "step.action",
  handled: "finished",
  branch: "step.action",
  two: "finished",
  within: "finished",
} as const;
type Part = keyof typeof ENDS & UndoPart;

/** Runs the part to its end, its charge undone on the way. */
const undone = async (
  app: TestApp,
  start: Parameters<typeof execute>[1],
  part: Part,
): Promise<string> => {
  if (ENDS[part] === "cancelled")
    outbound.afterCharge = () => app.cancel(THREAD, { ownerId: OWNER });
  return execute(app, start, { text: "pay" }, { threadId: THREAD, ownerId: OWNER }).then(
    ({ status }) => status,
    (error: unknown) => String((error as { readonly code?: unknown }).code),
  );
};

const ROOT = "execution-1";
const under = (executionId: string, parent: string, depth: number) => ({
  ...{ executionId, parent, root: ROOT, depth },
});
/** Where each part's charge was made, so where its refund runs; and the node that launched that execution. */
const PLACES: Readonly<Record<Part, readonly [object, string | undefined]>> = {
  root: [{ executionId: ROOT, parent: undefined, root: ROOT, depth: 1 }, undefined],
  child: [under("execution-2", ROOT, 2), "inner"],
  far: [under("execution-2", ROOT, 2), "queued"],
  farther: [under("execution-3", "execution-2", 3), "queued"],
  finished: [under("execution-2", ROOT, 2), "charged"],
  handled: [under("execution-2", ROOT, 2), "charged"],
  branch: [under("execution-2", ROOT, 2), "charged"],
  two: [under("execution-3", "execution-2", 3), "charged"],
  within: [under("execution-3", "execution-2", 3), "charged"],
};
const PARTS = Object.keys(PLACES) as readonly Part[];

for (const store of ["memory", "sqlite"] as const) {
  const name = `tree-${store}`;
  const { application, starts } = undoApplicationOf(name, "none", store === "sqlite");

  describe(`an undo in its tree, ${store}`, () => {
    const test = testWith(application, { storage: "listed" });

    for (const part of PARTS) {
      test(`${part}: it knows its place in the tree`, async ({ app }) => {
        expect(await undone(app, starts[part], part)).toBe(ENDS[part]);

        const [place, launcher] = PLACES[part];
        const launchedBy = launcher === undefined ? undefined : `${name}-${launcher}-workflow`;
        expect(outbound.refundRan).toEqual({ ...place, launchedBy });
      });

      test(`${part}: its call is listed with the tree and kept in its record`, async ({ app }) => {
        await undone(app, starts[part], part);

        const listed = await app.outboundCallsOf(TREE);
        expect(paid(listed)).toEqual(["charge", "refund"]);
        const [record] = await app
          .resolve(ExecutionHistoryRepository)
          .findAllByExecutionId("execution-1");
        expect(paid(record?.outboundCalls)).toEqual(["charge", "refund"]);
      });

      for (const scope of [{ threadId: THREAD }, { ownerId: OWNER }])
        test(`${part}: an erasure by ${Object.keys(scope).join()} leaves nothing of it`, async ({
          app,
        }) => {
          await undone(app, starts[part], part);

          await erasedOn(app, scope);

          const calls = await everyCallOf(app);
          expect(paid(calls)).toEqual(["charge", "refund"]);
          expect(JSON.stringify(calls)).not.toContain(PAYER);
        });

      test(`${part}: an undo still running when its tree is erased keeps nothing`, async ({
        app,
      }) => {
        outbound.beforeRefund = () =>
          erasedOn(
            app,
            { threadId: THREAD },
            { abandonUndo: true, undoDrainTimeout: 0 as Milliseconds },
          );

        await undone(app, starts[part], part);

        const isKept = JSON.stringify(await everyCallOf(app)).includes(PAYER);
        const sent = outbound.sent.filter((call) => call !== "notice");
        expect({ sent, isKept }).toEqual({ sent: ["charge"], isKept: false });
      });

      test(`${part}: an unanswered refund is told and listed as pending`, async ({ app }) => {
        outbound.isRefundUnanswered = true;

        // nobody knows whether the refund was made (#1843): the tree waits for the word on it
        expect(await undone(app, starts[part], part)).toBe("paused");

        const listed = await app.outboundCallsOf(TREE);
        expect(
          listed.map((call) => [call.name, call.status]).filter(([called]) => called !== "notice"),
        ).toEqual([
          ["charge", OutboundCallStatus.Completed],
          ["refund", OutboundCallStatus.Pending],
        ]);
        const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
        expect(calls.map((call) => call.name)).toEqual(["refund"]);
      });
    }
  });
}
