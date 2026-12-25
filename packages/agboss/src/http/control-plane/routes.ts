import type { Route } from "./route-types.js";
import { ERASE_ROUTES } from "./routes-erase.js";
import { EXECUTION_CHANGE_ROUTES } from "./routes-executions-change.js";
import { EXPERIMENT_ROUTES } from "./routes-experiments.js";
import { EXPERIMENT_CHANGE_ROUTES } from "./routes-experiments-change.js";
import { HOLD_ROUTES } from "./routes-holds.js";
import { PAUSE_ROUTES } from "./routes-pauses.js";
import { READ_ROUTES } from "./routes-read.js";
import { REFLECTION_ROUTES } from "./routes-reflection.js";
import { REFLECTION_CHANGE_ROUTES } from "./routes-reflection-change.js";
import { SCHEDULE_ROUTES } from "./routes-schedules.js";
import { THREAD_ROUTES } from "./routes-threads.js";

/** Every route of the control plane. The listener loads them with its first admitted request: the root entry, which exports it, loads none. */
export const CONTROL_PLANE_ROUTES: readonly Route[] = [
  ...READ_ROUTES,
  ...REFLECTION_ROUTES,
  ...REFLECTION_CHANGE_ROUTES,
  ...EXPERIMENT_ROUTES,
  ...EXPERIMENT_CHANGE_ROUTES,
  ...SCHEDULE_ROUTES,
  ...PAUSE_ROUTES,
  ...THREAD_ROUTES,
  ...HOLD_ROUTES,
  ...EXECUTION_CHANGE_ROUTES,
  ...ERASE_ROUTES,
];
