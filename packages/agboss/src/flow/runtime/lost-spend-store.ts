import { spendNotIn } from "../../finops/pass-spend.js";
import { LedgerState, withLedgerMarkRead } from "../../finops/ledger-mark.js";
import type { UsageRecord } from "../../finops/usage.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../../infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { TaskConfig } from "./lost-pass-records.js";

/**
 * What a pass spent and left to nobody, for the pass that goes on (#1872): one that hands its tree over, or parks it,
 * stops its steps with no record written, and their spend is in the ledger alone. It is kept in the tree's keys, which
 * any instance reads and which go with the tree. The next pass gives it to the first step it runs, whose write brings it
 * into the checkpoint; a tree that ends without a pass takes it into its record. A child on any instance keeps what its
 * worker's pass lost there too, under its own id: its next pass, or its parent at its end, takes it.
 */

/** The reserved tree keys of it: one per pass that lost some, numbered from 0. */
export const LOST_SPEND_KEY = "@agboss/lost-spend/";

/** The `configurable` key a pass carries it under to its first step. */
export const LOST_SPEND_CONFIG = "agbossLostSpend";

type TreeKeys = Pick<ExecutionTreeRepository, "saveIfAbsentInTree" | "findByIdInTree">;

/** `record` with an identity a later pass knows it by: the ledger's, or, with no budgets to give one, a key of its own. */
const identified = (record: UsageRecord, id: string, madeAt: Date): UsageRecord =>
  record.ledger?.state === LedgerState.Written || record.ledgerKey !== undefined
    ? record
    : { ...record, ledgerKey: { id, madeAt } };

/** What one pass lost. */
interface LostSpend {
  /** The execution whose pass it was: the root, or a child on any instance. */
  readonly executionId: string;
  readonly usage: readonly UsageRecord[];
}

/** Keeps what a pass lost in the tree's keys, under the first number that is free. */
export async function keepLostSpend(
  trees: TreeKeys,
  tree: ExecutionTree,
  { executionId, usage }: LostSpend,
  madeAt: Date,
): Promise<void> {
  if (usage.length === 0) return;
  for (let pass = 0; ; pass += 1) {
    const key = `${LOST_SPEND_KEY}${String(pass)}`;
    const named = usage.map((record, index) =>
      identified(record, `lost:${tree.rootExecutionId}:${String(pass)}:${String(index)}`, madeAt),
    );
    const kept: LostSpend = { executionId, usage: named };
    if (await trees.saveIfAbsentInTree(tree, key, JSON.stringify(kept))) return;
  }
}

/** What reads the kept spend: the tree's keys, and the log that says when they do not answer. */
export interface LostSpendReader {
  readonly compensation?:
    { readonly trees?: Pick<TreeKeys, "findByIdInTree"> | undefined } | undefined;
  readonly log?: Pick<FrameworkLog, "warn"> | undefined;
}

/**
 * What the tree's passes lost, or one execution's; keys that do not answer are told in the log and fail no execution:
 * they stay, and are read again by whoever goes on with the tree or ends it.
 */
export async function readLostSpend(
  { compensation, log }: LostSpendReader,
  tree: ExecutionTree,
  executionId?: string,
): Promise<readonly UsageRecord[]> {
  try {
    return await lostSpendOf(compensation?.trees, tree, executionId);
  } catch (error) {
    const { tenantId, rootExecutionId } = tree;
    const text = `what the stopped steps of execution ${executionId ?? rootExecutionId} spent could not be read, its record may show less than the ledger: ${String(error)}`;
    log?.warn("cost.lost-spend-unread", text, {
      executionId: executionId ?? rootExecutionId,
      tenantId,
    });
    return [];
  }
}

/** What the tree's passes lost so far, oldest first: all of them, or one execution's; nothing without tree keys. */
export async function lostSpendOf(
  trees: Pick<TreeKeys, "findByIdInTree"> | undefined,
  tree: ExecutionTree,
  executionId?: string,
): Promise<readonly UsageRecord[]> {
  const found: UsageRecord[] = [];
  for (let pass = 0; trees !== undefined; pass += 1) {
    const kept = await trees.findByIdInTree(tree, `${LOST_SPEND_KEY}${String(pass)}`);
    if (typeof kept !== "string") break;
    // this module wrote it: its own records, read back as a checkpoint's are
    const lost = JSON.parse(kept) as LostSpend;
    if (executionId === undefined || lost.executionId === executionId)
      found.push(...lost.usage.map(withLedgerMarkRead));
  }
  return found;
}

/** The `configurable` entry that gives `lost` to the first step of a pass; none when nothing was lost. */
export const lostSpendConfig = (lost: readonly UsageRecord[]): Readonly<Record<string, unknown>> =>
  lost.length === 0 ? {} : { [LOST_SPEND_CONFIG]: [...lost] };

/** Takes what the pass was given: the first step that asks has it all, as it was counted; every later one nothing. */
export function takeLostSpend(config: TaskConfig | undefined): readonly UsageRecord[] {
  const given: unknown = config?.configurable?.[LOST_SPEND_CONFIG];
  return Array.isArray(given) ? (given.splice(0) as UsageRecord[]) : [];
}

/** What passes of the execution lost and its state, with `spent`, does not hold yet. */
export const lostBeforeOf = async (
  deps: LostSpendReader,
  tree: ExecutionTree,
  executionId: string,
  spent: readonly UsageRecord[],
): Promise<readonly UsageRecord[]> =>
  spendNotIn(await readLostSpend(deps, tree, executionId), spent);
