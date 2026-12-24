import type * as AuditLog from "./audit-log.js";
import type { HeldLeases } from "./execution-leases.js";
import type { EventMask, ExecutionObserverManager } from "../core/observer-manager.js";
import { eventMaskOf } from "../flow/context/tenant-scope.js";
import { lazyLoad, type Clock } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionAuditLogRepository } from "../infrastructure/execution-audit-log.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";

/** What an instance records its audit events with. */
export interface AuditLogWriter {
  readonly repository: ExecutionAuditLogRepository;
  /** The application's observers, unmasked: they get the event as `mask` shows it. */
  readonly observer: ExecutionObserverManager;
  /** What an event and its row show (the application's PII observability mask). */
  readonly mask: EventMask;
  readonly log: FrameworkLog;
  readonly clock: Clock;
  /** The recording (`audit-log.ts`), loading since the instance was built. */
  readonly recording: Promise<typeof AuditLog>;
  /** The instance's count of the leases it holds (#485); absent = not counted. */
  readonly heldLeases?: HeldLeases | undefined;
}

/** What an instance's audit log is made of besides its infrastructure. */
export interface AuditLogParts {
  readonly observer: ExecutionObserverManager;
  /** The application's PII observability mask. */
  readonly mask: ObservabilityMask;
  readonly log: FrameworkLog;
  /** The instance's count of held leases (#485). */
  readonly heldLeases?: HeldLeases | undefined;
}

/** The instance's audit log: its store and clock, its observers, the application's mask. */
export const auditLogWriterOf = (
  infrastructure: Pick<Infrastructure, "auditLog" | "clock">,
  { mask, ...parts }: AuditLogParts,
): AuditLogWriter => ({
  ...parts,
  repository: infrastructure.auditLog,
  mask: eventMaskOf(mask),
  clock: infrastructure.clock,
  recording: lazyLoad(import("./audit-log.js")),
});
