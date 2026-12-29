// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `cancel-requests` shard (split from `cancel`). */
export function cancelRequestsShard() {
  return {
    configFile: "vitest.mutation-cancel-requests.config.ts",
    mutate: [
      "src/app/cancel-bound.ts",
      "src/app/cancel-marks.ts",
      "src/app/cancel-paused.ts",
      "src/app/cancel-remote.ts",
      "src/app/cancel-requests.ts",
      "src/app/cancel-resting.ts",
      "src/app/cancel-thread.ts",
      "src/app/cancel-watch.ts",
      "src/app/interrupt-requests.ts",
      "src/app/cancel-fenced.ts",
      "src/core/execution-cancelled.ts",
    ],
  };
}

/** The `cancel-pause` shard (split from `cancel`). */
export function cancelPauseShard() {
  return {
    configFile: "vitest.mutation-cancel-pause.config.ts",
    mutate: [
      "src/app/external-pause.ts",
      "src/app/pause-thread.ts",
      "src/app/unpause-thread.ts",
      "src/app/thread-roots.ts",
      "src/app/unpause-move.ts",
      "src/app/unpause-continue.ts",
      "src/app/own-execution.ts",
      "src/app/parked-output.ts",
      "src/app/paused-tree.ts",
      "src/app/operator-caller.ts",
    ],
  };
}

/** The `cancel-leases` shard (split from `cancel`, #1609: lease lifecycle and reporting). */
export function cancelLeasesShard() {
  return {
    configFile: "vitest.mutation-cancel-leases.config.ts",
    mutate: [
      "src/app/take-end.ts",
      "src/app/lease-guard.ts",
      "src/app/lease-lost.ts",
      "src/app/lease-stopped.ts",
      "src/app/lease-releases.ts",
      "src/app/lease-reporting.ts",
    ],
  };
}

/** The `cancel-stops` shard (split from `cancel-leases`, #1609: stops, interrupts, deferred ends). */
export function cancelStopsShard() {
  return {
    configFile: "vitest.mutation-cancel-stops.config.ts",
    mutate: [
      "src/app/stop-requests.ts",
      "src/app/stop-thread.ts",
      "src/app/interrupt-controls.ts",
      "src/app/interrupt-mode.ts",
      "src/app/request-checks.ts",
      "src/app/lease-marks.ts",
      "src/core/step-local.ts",
      "src/flow/runtime/outside-step.ts",
      "src/application/app-door.ts",
      "src/app/fenced-holder.ts",
      "src/app/deferred-end.ts",
      "src/app/deferred-rest.ts",
    ],
  };
}
