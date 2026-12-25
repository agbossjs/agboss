/** Where a call's cost comes from. */
export enum CostSource {
  /** Reported by the provider: exact. */
  Api = "api",
  /** Tokens × the model's configured price. */
  PriceTable = "price-table",
  /**
   * No price (#1318, #1313): a provider that reports no cost and has no price table — a CLI or a
   * local model — so the call's `costUsd` is 0 while its tokens are real. Written to the ledger and
   * counted against token budgets (`maxTokens`), and counted as a call in a report.
   */
  Unpriced = "unpriced",
  /**
   * The provider answered and billed the call, and how many tokens it counted is not known (review 0.1.4 M2): the answer
   * broke off, or reported no usage. The tokens are estimated from the sizes of the request and of what came; `costUsd` is
   * the estimate at the model's price, 0 when it has none. It counts against budgets like every spend.
   */
  Estimated = "estimated",
  /** Reported by a paid tool (or a service step) itself. */
  Tool = "tool",
  /**
   * Not known (#853): a pass of a step that lost its lease before the step ended — a crash, a frozen
   * instance — whose recovery ran the step again. Its calls may have been sent and billed, or not:
   * the record has no amount (`costUsd` 0) and counts nothing against a budget; reports count it
   * apart (`CostReport.unknownCalls`). Also a model call a judge, an arbiter, a guardrail or a router in code left under
   * way when its run ended (#1872): if it answers, its cost goes to the budgets' ledger alone.
   */
  Unknown = "unknown",
}

/** `record`, when its tokens are an estimate marked as one: never stored as a provider's report (review 0.1.4 M2). */
export const estimatedIf = <T extends { readonly costSource: CostSource }>(
  isEstimated: boolean | undefined,
  record: T,
): T => (isEstimated === true ? { ...record, costSource: CostSource.Estimated } : record);
