import type { CompensationEntry } from "../compensation.js";
import type { PiiTokenMap } from "../../pii/tokens.js";
import type { EndedChildRecord } from "../runtime/child-records.js";
import type { MeshCallServices } from "../../mesh/mesh-call.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { RagSearchReport } from "../runtime/rag-calls.js";
import type { CallRecorders } from "../runtime/a2a-calls.js";
import type { LimitError } from "../../core/error-families/limit-errors.js";
import type { CostCounter } from "../../infrastructure/cost-ledger.repository.js";
import type { InterruptReason } from "../../app/interrupt-types.js";

/**
 * What the framework's own code needs inside a frame (internal, never on the context): where a
 * tool call's model spend goes (a model call a framework service makes for a tool).
 */
export interface FrameServices extends CallRecorders {
  readonly reportUsage?: (usage: UsageRecord) => void;
  /**
   * `reportUsage` of spend whose caller is final (#1609): what a tool call of the step's agent paid stays `tool:<name>` (or its
   * `costCaller`) as the ledger has it, never the step's. Only the step's own loop asks for it: a child's spend goes to its
   * parent by `reportUsage`, under the parent's step's name.
   */
  readonly reportNamedUsage?: (usage: UsageRecord) => void;
  /**
   * Counts what a call was billed in the budgets and their ledger at once (#1872), and gives the record back as the
   * ledger has it: whoever asked keeps that one. `isLate`: the step's record is closed and shows the call already, so
   * the ledger alone takes its price.
   */
  readonly tally?: (usage: UsageRecord, isLate?: boolean) => UsageRecord;
  /**
   * Where a search of a `@Rag` made inside a tool call is recorded (#887): the agent's loop keeps it
   * with the visit's retrievals. Absent where no loop is (an action's step, a unit runner): not recorded.
   */
  readonly reportRetrieval?: (search: RagSearchReport) => void;
  /**
   * The step's input as its node reads it (`InputOf<X>`, read when asked): what a test's
   * `when(…)` script binds a model call to (#262). Absent in a tool call's frame.
   */
  readonly input?: () => Readonly<Record<string, unknown>>;
  /** What a tool call or an undo was given (#1763): it has no `input`, and its log entries may quote it. */
  readonly held?: () => unknown;
  /** Where a child execution the step launched is recorded when it ends (#263). */
  readonly recordChild?: (record: EndedChildRecord) => void;
  /**
   * Where a failed child's PII tokens go (#263, #120): into the parent's state with the error, so
   * the side path that takes it reveals what the child masked — never on the error itself.
   */
  readonly keepPiiTokens?: (tokens: PiiTokenMap) => void;
  /**
   * Where a failed child's undone entries go (#340): into the parent's state with the error, so a
   * later pass never undoes them again.
   */
  readonly keepCompensations?: (entries: readonly CompensationEntry[]) => void;
  /**
   * An `onInterrupted` cleanup of the step threw (#1341b): `onInterruptCleanupError` and a log entry;
   * the remaining cleanups still run. Absent where no observer is (a unit runner): nothing is reported.
   */
  readonly interruptCleanupFailed?: (reason: InterruptReason, error: unknown) => Promise<void>;
  /**
   * The bound of a step's `onInterrupted` cleanups, all together (#1341b: `executionLimits.shutdownTimeout`):
   * past it the step goes on — the lease is released, the undo starts — and the cleanup left is
   * reported as failed (`onInterruptCleanupError`) and not run. `sleep` is the clock's.
   */
  readonly interruptBound?: {
    readonly timeout: number;
    readonly sleep: (delay: number, signal?: AbortSignal) => Promise<void>;
    readonly now?: () => number;
  };
  /**
   * The execution's own signal (before a launch's `giveUp` signal is combined in): lets
   * `interruptReasonOf` give `app.cancel` / `app.stop` / `app.pause` precedence over `Dropped` (#1341).
   */
  readonly executionSignal?: AbortSignal;
  /** A tool call's mesh services (#398 PR 2): what its remote calls claim and report. */
  readonly meshCall?: MeshCallServices;
  /**
   * What the execution may still spend, in USD (#810): what a remote call made by a step's own
   * code (an action's) claims in its envelope; `undefined` without budgets.
   */
  readonly remainingBudget?: () => number | undefined;
  /** The tokens the execution may still use (#1318): claimed beside the dollars; `undefined` without a token budget. */
  readonly remainingTokens?: () => number | undefined;
  /**
   * The budget `extra` more spend would exhaust now, as its error (#1519): an embeddings batch's worst case
   * checked before it is sent. Absent where no budgets are counted (a unit runner): no check.
   */
  readonly breachIf?: (extra: {
    readonly usd: number;
    readonly tokens: number;
  }) => LimitError.Budget | undefined;
  /** The budget counters of the execution at `now` (#1843). */
  readonly countersNow?: (now?: Date) => readonly CostCounter[];
  /**
   * Checks room and reserves `costUsd` locally under `idempotencyKey` (#1843), in place of what is reserved there.
   * What it returns undoes it: for a call that was not recorded after all.
   */
  readonly reserveBudget?: (
    idempotencyKey: string,
    costUsd: number,
    counters: readonly CostCounter[],
  ) => () => void;
  /** Releases a local or cached reservation for `idempotencyKey` (#1843). */
  readonly releaseBudgetReservation?: (idempotencyKey: string) => void;
  /**
   * Books spend that may be in the ledger already (#1843, a completed call replayed) under its `ledgerKey`, to `counters`:
   * never counted a second time, not even until the ledger answers. What is reserved under `idempotencyKey` is released as it
   * is counted. The record to report, marked as in the ledger.
   */
  readonly bookOnce?: (
    record: UsageRecord,
    counters: readonly CostCounter[],
    idempotencyKey: string,
  ) => Promise<UsageRecord>;
}
