/**
 * #1621 — the audit row of a fork: every live one leaves one on the tree it was made from, before its first step, with who asked
 * for it, its id and how it ran, and no value of either execution. A dry run of one's own thread leaves none.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { ExecutionAuditLogRepository } from "../../../src/index.js";
import { ExecutionAuditEventKind } from "../../../src/infrastructure/execution-audit-log.repository.js";
import type { ResolvedForkSource } from "../../../src/app/fork-source.js";
import { recordFork } from "../../../src/app/fork-audit.js";
import { ActorKeyring } from "../../../src/infrastructure/actor-keys.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionAuditLogRepository } from "../../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import { TEST_PSEUDONYM_KEY } from "../../../src/pii/application-key.js";
import { testWith, type WorkflowFixtures } from "../../../src/testing/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { execute } from "../../helpers/flow.js";
import { erasedOn } from "../../helpers/erased.js";
import { flags, outside, PayWorkflowStart, PlainApplication } from "./fork-pay.fixture.js";

/** The key `testWith` gives an application that names none. */
const KEYRING = new ActorKeyring({ key: TEST_PSEUDONYM_KEY });

const plain = testWith(PlainApplication);
type App = WorkflowFixtures["app"];

const PAY = { orderId: "o7", payer: "jane.doe@example.com" };
const SHIP = {
  fromStep: "ship-action",
  dryRun: false,
  acknowledgeNonIdempotentEffects: ["ship-action"],
} as const;

beforeEach(() => {
  outside.length = 0;
  flags.shipFails = false;
});

const paid = async (app: App): Promise<string> => {
  const { executionId } = await execute(app, PayWorkflowStart, PAY);
  outside.length = 0;
  return executionId;
};

const forksOf = async (app: App, rootExecutionId: string) =>
  (await app.auditLogOf({ tenantId: "default", rootExecutionId })).filter(
    (row) => row.kind === ExecutionAuditEventKind.Forked,
  );

describe("#1621: the audit row of a live fork", () => {
  plain(
    "names the fork, its step and a pseudonym of who asked on the source's tree",
    async ({ app }) => {
      const executionId = await paid(app);

      const forked = await app.fork({ ...SHIP, executionId, actor: { id: "ops-7", orgId: "ops" } });

      expect(await forksOf(app, executionId)).toEqual([
        {
          kind: "forked",
          occurredAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u) as string,
          tenantId: "default",
          rootExecutionId: executionId,
          executionId,
          forkExecutionId: forked.executionId,
          mode: "live",
          forkedFromStep: { nodeId: "ship-action", visitNumber: 1 },
          actor: {
            id: KEYRING.pseudonymOf("default", "ops-7"),
            orgId: KEYRING.orgPseudonymOf("default", "ops"),
          },
        },
      ]);
      expect(await forksOf(app, forked.executionId)).toEqual([]);
    },
  );

  plain(
    "the name is on the fork's own status history, until the actor is anonymised: then both hold the one pseudonym",
    async ({ app }) => {
      const executionId = await paid(app);
      const { threadId } = await app.fork({ ...SHIP, executionId, actor: { id: "ops-7" } });
      const started = async () => (await app.getStatusHistory(threadId))[0];
      expect(await started()).toMatchObject({
        trigger: "start",
        actor: "ops-7",
        reason: `fork of ${executionId}`,
      });

      await erasedOn(app, { actorId: "ops-7" });

      const [row] = await forksOf(app, executionId);
      expect(row).toMatchObject({ actor: { id: (await started())?.actor } });
      expect((await started())?.actor).toBe(KEYRING.pseudonymOf("default", "ops-7"));
    },
  );

  plain(
    "the name goes with the fork when its thread is erased; the audit row stays",
    async ({ app }) => {
      const executionId = await paid(app);
      const { threadId } = await app.fork({ ...SHIP, executionId, actor: { id: "ops-7" } });

      await erasedOn(app, { threadId });

      expect(JSON.stringify(await app.getStatusHistory(threadId))).not.toContain("ops-7");
      const rows = await forksOf(app, executionId);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain("ops-7");
    },
  );

  plain("one nobody is named for has no actor", async ({ app }) => {
    const executionId = await paid(app);

    const { threadId } = await app.fork({ ...SHIP, executionId });

    const [row] = await forksOf(app, executionId);
    expect(row).toMatchObject({ mode: "live" });
    expect(row).not.toHaveProperty("actor");
    expect((await app.getStatusHistory(threadId))[0]?.actor).toBeUndefined();
  });

  plain("is there for a fork that failed", async ({ app }) => {
    const executionId = await paid(app);
    flags.shipFails = true;

    await expect(app.fork({ ...SHIP, executionId })).rejects.toThrow();

    expect(await forksOf(app, executionId)).toHaveLength(1);
  });

  plain("a store that cannot keep it stops the fork before it does anything", async ({ app }) => {
    const executionId = await paid(app);
    const log = app.resolve(ExecutionAuditLogRepository);
    const save = log.save.bind(log);
    log.save = (row) =>
      row.kind === ExecutionAuditEventKind.Forked
        ? Promise.reject(new Error("the disk is full"))
        : save(row);

    await expect(app.fork({ ...SHIP, executionId })).rejects.toThrow("the disk is full");

    expect(outside).toEqual([]);
  });

  plain("neither a dry run nor a refused fork leaves one", async ({ app }) => {
    const executionId = await paid(app);

    await app.fork({ executionId, fromStep: "ship-action", actor: { id: "ops-7" } });
    await expect(
      app.fork({ executionId, fromStep: "ship-action", dryRun: false }),
    ).rejects.toBeInstanceOf(ForkError.UnacknowledgedEffects);

    expect(await forksOf(app, executionId)).toEqual([]);
  });

  plain("an operator with a blank name is refused before anything is read", async ({ app }) => {
    await expect(
      app.fork({ ...SHIP, executionId: "nobody", actor: { id: " " } }),
    ).rejects.toMatchObject({ kind: "dto-invalid" });
  });
});

describe("#1621: the audit row of an application with no key to make a pseudonym", () => {
  it("names nobody: neither the actor nor their organisation is written", async () => {
    const auditLog = new InMemoryExecutionAuditLogRepository(new InMemoryDatabase());
    const source = asFixture<ResolvedForkSource>({
      record: { tenantId: "t1", executionId: "source" },
      workflow: { deps: {} },
    });

    await recordFork({ auditLog, actorKeyring: undefined }, source, {
      request: { dryRun: false, actor: { id: "ops-7", orgId: "ops" } },
      executionId: "fork",
      target: { nodeId: "ship-action", visitNumber: 1, index: 0 },
    });

    const rows = await auditLog.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
      "t1",
      "source",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty("actor");
    expect(JSON.stringify(rows)).not.toContain("ops");
  });
});
