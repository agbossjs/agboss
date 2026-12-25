import type { UsageRecord } from "../finops/usage.js";
import type { Clock } from "../infrastructure/clock.js";
import type { CostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import type { ExecutionBudgetRecord } from "./budget-check.js";
import type { OutboundReservationStore } from "./budget-reservations.js";
import { BudgetMeter } from "./execution-budgets.js";
import type { ExecutionDeadline } from "./execution-deadline.js";

/** A pass's budgets over the records the execution keeps. */
export const meterOf = (
  application: {
    readonly ledger: CostLedgerRepository;
    readonly clock: Clock;
    readonly outboundCalls?: OutboundReservationStore | undefined;
  },
  records: readonly ExecutionBudgetRecord[],
  spentBefore: number,
  deadline?: ExecutionDeadline,
  // Stryker disable next-line ArrayDeclaration: a stray string has no ledgerId, so it counts no id
  counted: readonly UsageRecord[] = [],
  knownTenantId?: string,
): BudgetMeter =>
  new BudgetMeter(
    records,
    application.ledger,
    application.clock,
    spentBefore,
    deadline,
    counted,
    application.outboundCalls,
    knownTenantId,
  );
