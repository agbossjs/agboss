// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `keys-and-calls-identity` shard (split from `keys-and-calls`). */
export function keysAndCallsIdentityShard() {
  return {
    configFile: "vitest.mutation-keys-and-calls-identity.config.ts",
    mutate: [
      "src/infrastructure/fenced-effect-key.ts",
      "src/infrastructure/step-rows.ts",
      "src/infrastructure/fenced-effect-fingerprint.ts",
      "src/infrastructure/idempotency-errors.ts",
      "src/infrastructure/issued-keys.ts",
      "src/core/key-text-rule.ts",
    ],
  };
}

/** The `keys-and-calls-idempotency` shard (split from `keys-and-calls`). */
export function keysAndCallsIdempotencyShard() {
  return {
    configFile: "vitest.mutation-keys-and-calls-idempotency.config.ts",
    mutate: [
      "src/core/errors.ts",
      "src/app/idempotency.ts",
      "src/app/idempotency-work.ts",
      "src/graph/agent-loop/call-ids.ts",
    ],
  };
}

/** The `keys-and-calls-settle` shard (split from `keys-and-calls`). */
export function keysAndCallsSettleShard() {
  return {
    configFile: "vitest.mutation-keys-and-calls-settle.config.ts",
    mutate: [
      "src/app/settle-request.ts",
      "src/app/settle-outbound-call.ts",
      "src/app/settle-price-booking.ts",
      "src/app/outbound-call-late.ts",
      "src/application/pending-call-look.ts",
    ],
  };
}

/** The `keys-and-calls-runtime` shard (split from `keys-and-calls`). */
export function keysAndCallsRuntimeShard() {
  return {
    configFile: "vitest.mutation-keys-and-calls-runtime.config.ts",
    mutate: [
      "src/app/outbound-call-contract.ts",
      "src/app/outbound-call-defaults.ts",
      "src/app/outbound-call-errors.ts",
      "src/app/outbound-recovery.ts",
      "src/app/outbound-call-join.ts",
      "src/app/outbound-call-business.ts",
      "src/app/outbound-call-endings.ts",
      "src/app/outbound-call-cost.ts",
      "src/infrastructure/outbound-call-record.ts",
    ],
  };
}
