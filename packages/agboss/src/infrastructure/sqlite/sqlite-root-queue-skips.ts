import type { RefusedRoot, RootClaimCodecs } from "../root-claim.js";

/** What a claim of the root queue passes over on a SQLite file: the roots of an unread codec (#1689) and the refused ones (#1609). */

/** A condition of a row and its parameters. */
interface SkippedSql {
  readonly sql: string;
  readonly params: readonly (string | number)[];
}

/** The condition of a row (`alias`) whose payload codec the claimer cannot read and that was queued within the wait (#1689), and its parameters. */
export function unreadOnlySql(codecs: RootClaimCodecs, alias: string): SkippedSql {
  return {
    sql: `(${alias}.payload_codec IS NOT NULL AND ${alias}.queued_at >= ?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) AS known WHERE known.value = ${alias}.payload_codec))`,
    params: [codecs.giveUpBefore.getTime(), JSON.stringify(codecs.known)],
  };
}

/**
 * The condition and its parameters of the rows a claim with `codecs` passes over (#1689): an unread `Queued` row (`alias`), and
 * every later `Queued` row of its thread (after it by `queued_at`, then `execution_id`), which waits behind it.
 */
export const unreadRootSql = (codecs: RootClaimCodecs, alias: string): SkippedSql =>
  withWaitingSql((row) => unreadOnlySql(codecs, row), alias);

/** `only` of the row `alias`, or of a `Queued` row of its thread before it. */
function withWaitingSql(only: (alias: string) => SkippedSql, alias: string): SkippedSql {
  const own = only(alias);
  const head = only("head");
  return {
    sql: `(${own.sql} OR EXISTS (SELECT 1 FROM root_execution_queue head
      WHERE head.tenant_id = ${alias}.tenant_id AND head.thread_id = ${alias}.thread_id AND head.status = 'queued'
        AND head.erased = 0 AND ${head.sql}
        AND (head.queued_at < ${alias}.queued_at
          OR (head.queued_at = ${alias}.queued_at AND head.execution_id < ${alias}.execution_id))))`,
    params: [...own.params, ...head.params],
  };
}

/** The condition of a row (`alias`) that is one of `refused` (#1609). */
const refusedOnlySql = (refused: readonly RefusedRoot[], alias: string): SkippedSql => ({
  sql: `(${alias}.tenant_id, ${alias}.execution_id) IN (
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`,
  params: [JSON.stringify(refused.map((root) => [root.tenantId, root.executionId]))],
});

/** What a claim passes over, as conditions that begin with ` AND`: the rows of an unread codec, the refused ones, and those behind either. */
export function passedOverSql(
  claim: {
    readonly codecs: RootClaimCodecs | undefined;
    readonly refused?: readonly RefusedRoot[] | undefined;
  },
  alias: string,
): SkippedSql {
  const { codecs, refused = [] } = claim;
  const skipped = [
    ...(codecs === undefined ? [] : [unreadRootSql(codecs, alias)]),
    ...(refused.length === 0 ? [] : [withWaitingSql((row) => refusedOnlySql(refused, row), alias)]),
  ];
  return {
    sql: skipped.map(({ sql }) => ` AND NOT ${sql}`).join(""),
    params: skipped.flatMap(({ params }) => params),
  };
}
