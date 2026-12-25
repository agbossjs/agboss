import type { BuildCommands } from "./build-types.js";
import type { EraseCommands } from "./erase-types.js";
import type { ScheduleCommands } from "./schedule-control-types.js";
import type { HoldCommands } from "./hold-types.js";
import type { SettleCommands } from "./settle-types.js";
import type { AnyTenantApp } from "./types.js";

/**
 * One workflow of an application at run time (internal): the app without the instance's probes and
 * audit log.
 */
export type WorkflowApp = Omit<
  AnyTenantApp,
  | "getExecution"
  | "getStatusHistory"
  | "readClusterDemand"
  | "listExecutions"
  | "recordFeedback"
  | "reflection"
  | "fork"
  | "checkLiveness"
  | "checkReadiness"
  | "executionExpectations"
  | "auditLogOf"
  | "watchExecution"
  | "outboundCallsOf"
  | "pendingOutboundCallsOf"
  | "listPauses"
  | "flushLogs"
  | "role"
  | "simulate"
  | "experiments"
  | keyof HoldCommands<unknown>
  | keyof EraseCommands
  | keyof SettleCommands<unknown>
  | keyof BuildCommands
  | keyof ScheduleCommands
>;
