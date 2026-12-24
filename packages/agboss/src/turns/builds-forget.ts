import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { BuildStore, UnrecordedBuildPage, UnrecordedBuildQuery } from "./build-types.js";
import { inTransaction } from "./builds-rows.js";

/** The keyset of a page: `["tenant", "root"]` from the page before. */
const KEYSET = z.tuple([z.string(), z.string()]);
const TreeRow = z.object({ tenant_id: z.string(), root_execution_id: z.string() });

/** The application's build identities whose root has no record (#1689), by tenant and root. */
function unrecordedPage(
  db: DatabaseSync,
  { application, limit, after }: UnrecordedBuildQuery,
): UnrecordedBuildPage {
  const [tenant, root] = after === undefined ? ["", ""] : KEYSET.parse(JSON.parse(after));
  const rows = db
    .prepare(
      `SELECT b.tenant_id, b.root_execution_id FROM agboss_execution_builds b
       WHERE b.application_name = ? AND (b.tenant_id, b.root_execution_id) > (?, ?)
         AND NOT EXISTS (SELECT 1 FROM terns t WHERE t.tenant_id = b.tenant_id AND t.run_id = b.root_execution_id)
       ORDER BY b.tenant_id, b.root_execution_id LIMIT ?`,
    )
    .all(application, tenant, root, limit)
    .map((row) => TreeRow.parse(row));
  const last = rows.length < limit ? undefined : rows.at(-1);
  return {
    items: rows.map((row) => ({ tenantId: row.tenant_id, rootExecutionId: row.root_execution_id })),
    ...(last === undefined
      ? {}
      : { next: JSON.stringify([last.tenant_id, last.root_execution_id]) }),
  };
}

/** The build identity of ended trees, removed with them (#1661). */
export function forgetting(
  db: DatabaseSync,
): Pick<BuildStore, "forgetExecutionBuilds" | "unrecordedBuilds"> {
  return {
    unrecordedBuilds: (query) => Promise.resolve(unrecordedPage(db, query)),
    forgetExecutionBuilds: (trees) =>
      Promise.resolve(
        inTransaction(db, () => {
          const remove = db.prepare(
            "DELETE FROM agboss_execution_builds WHERE tenant_id = ? AND root_execution_id = ?",
          );
          return trees.reduce(
            (removed, tree) =>
              removed + Number(remove.run(tree.tenantId, tree.rootExecutionId).changes),
            0,
          );
        }),
      ),
  };
}
