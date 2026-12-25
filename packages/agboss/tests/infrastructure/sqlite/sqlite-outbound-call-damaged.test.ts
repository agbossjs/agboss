/**
 * #1843 — one damaged row of a file hides no other call from an operator: a listing names it by its columns and shows the
 * rest. Once its data was erased nothing of it is left to list. A read by key still throws: what became of it is not known.
 */
import { describe, expect, it } from "vitest";
import { ErasureKind } from "../../../src/infrastructure/execution-erasure.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call-status.js";
import { SqliteOutboundCallRepository } from "../../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const OF_TREE = { tenantId: "t", rootExecutionId: "r" };

async function fileWith(damaged: string) {
  const connection = connectionTo(temporarySqlitePath());
  const calls = new SqliteOutboundCallRepository(connection, storeClockOf(new VirtualClock()));
  await calls.ping();
  const insert = connection.database.prepare(
    "INSERT INTO outbound_calls (scope_key, idempotency_key, name, tenant_id, root_execution_id, status, record) VALUES ('s', ?, ?, 't', 'r', 'pending', ?)",
  );
  insert.run("k1", "pay", damaged);
  insert.run("k2", "mail", JSON.stringify({ name: "mail", status: "pending", request: "{}" }));
  const listed = async () => {
    const page = await calls.findAllByTenantIdAndStatus({
      tenantId: "t",
      status: OutboundCallStatus.Pending,
      limit: 10,
    });
    const tree = await calls.findAllByTenantIdAndRootExecutionId("t", "r");
    expect(tree).toEqual(page.items);
    return tree;
  };
  const stored = () =>
    JSON.stringify(connection.database.prepare("SELECT record FROM outbound_calls").all());
  return { calls, listed, stored };
}

describe("#1843: a damaged row in a listing of calls", () => {
  for (const [what, damaged] of [
    ["is no JSON", '{"request":"card 4242'],
    ["is no record", '{"request":"card 4242"}'],
    ["is a text", '"card 4242"'],
  ] as const) {
    it(`a record that ${what} is named and marked, its text not shown, the call beside it listed`, async () => {
      const { listed } = await fileWith(damaged);

      const rows = await listed();

      expect(rows).toMatchObject([
        { ...OF_TREE, name: "pay", status: "pending", unreadable: true },
        { name: "mail" },
      ]);
      expect(JSON.stringify(rows)).not.toContain("4242");
    });

    it(`a record that ${what} is not met any more once it was erased`, async () => {
      const { calls, listed, stored } = await fileWith(damaged);

      await calls.eraseData({
        scope: { kind: ErasureKind.Tenant, tenantId: "t" },
        keys: () => Promise.resolve({ roots: [], threads: [] }),
      });

      expect((await listed()).map(({ name }) => name)).toEqual(["mail"]);
      expect(stored()).not.toContain("4242");
    });
  }
});
