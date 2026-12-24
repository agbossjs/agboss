/**
 * #1860: an undo's outbound call is masked and sent like its step's. With a PII policy listed by any workflow of the application, the
 * frame of an automatic undo had no mask, so its `Idempotency.sendOnce` was refused and the refund never left.
 */
import { beforeEach, describe, expect } from "vitest";
import { testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  outbound,
  PAYER,
  resetOutbound,
  undoApplicationOf,
} from "./fixtures/undo-outbound.fixture.js";

sqliteFilePerTest();
beforeEach(resetOutbound);

const THREAD = "t-undo";
const TREE = { tenantId: "default", rootExecutionId: "execution-1" };
/** A queued child the root's holder undoes has its undo's calls listed under its own id, not under its tree. */
const CHILD = { ...TREE, rootExecutionId: "execution-2" };
const PARTS = ["root", "child", "grandchild", "far", "join"] as const;

/** How the call ended: its status, or the code of what it threw. */
const endOf = (call: Promise<{ readonly status: string }>): Promise<string> =>
  call.then(
    ({ status }) => status,
    (error: unknown) => String((error as { code?: unknown }).code),
  );

for (const policies of ["none", "all", "another workflow"] as const)
  for (const store of ["memory", "sqlite"] as const) {
    const name = `${policies.replace(" ", "-")}-${store}`;
    const { application, starts } = undoApplicationOf(name, policies, store === "sqlite");

    describe(`policies listed by: ${policies}; ${store}`, () => {
      const test = testWith(application);
      const request = JSON.stringify({ order: 42, email: policies === "all" ? "<email>" : PAYER });

      for (const part of PARTS)
        for (const end of ["failure", "cancel"] as const)
          test(`${part}, ${end}: the refund is sent, its request stored as the charge's is`, async ({
            app,
          }) => {
            if (end === "cancel") outbound.afterCharge = () => app.cancel(THREAD);

            const ended = await endOf(
              execute(app, starts[part], { text: "pay" }, { threadId: THREAD }),
            );

            expect(ended).not.toBe("execution.compensation-failed");
            expect(outbound.sent).toEqual(["charge", "refund"]);
            const calls = [
              ...(await app.outboundCallsOf(TREE)),
              ...(await app.outboundCallsOf(CHILD)),
            ];
            expect(calls.map((call) => [call.name, call.request])).toEqual([
              ["charge", request],
              ["refund", request],
            ]);
          });

      test("a side path's call and a committing action's are sent", async ({ app }) => {
        await execute(app, starts.side, { text: "pay" });
        await execute(app, starts.commit, { text: "pay" });

        expect(outbound.sent).toEqual(["notice", "charge", "confirm"]);
      });
    });
  }
