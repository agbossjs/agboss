import { LIVENESS_PATHS, READINESS_PATHS } from "./deploy-model.js";

/**
 * The probes the generated manifests use: `/livez` every 10 s, 2 s to answer, 9 misses — a 90 s window, longer than the
 * 60 s a lease takes to be taken over — and `/readyz` every 5 s, 2 misses.
 */
export const PROBES = {
  livenessPath: LIVENESS_PATHS[0] ?? "/livez",
  readinessPath: READINESS_PATHS[0] ?? "/readyz",
  livenessPeriod: 10,
  livenessTimeout: 2,
  livenessThreshold: 9,
  readinessPeriod: 5,
  readinessThreshold: 2,
} as const;
