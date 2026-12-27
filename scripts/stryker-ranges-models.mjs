// The mutation shards of the model drivers (#1517), apart from stryker-ranges.mjs, which holds the file-size limit.

/**
 * #1517: the native Anthropic driver — the wire it writes (turns, tools, the four cache breakpoints, thinking
 * and its signatures), the stream it reads (events, usage, what a failed one had spent), the signals the stream
 * guard reads from Anthropic's events, what another dialect is sent, and the models it lists. No SDK: what it sends
 * and counts is what is billed, so no mutant lives.
 */
export function anthropicShard() {
  return {
    configFile: "vitest.mutation-anthropic.config.ts",
    mutate: ["src/models/anthropic/*.ts"],
  };
}

/**
 * #1618: the cloud auth and signing foundation — SigV4 (the canonical request, the signature, the presigned URL), the AWS
 * credential chain and its STS exchange, Entra ID's and Google's tokens, the single-flight renewal and the link-local
 * hosts a credential may be fetched from, the binary event-stream framing and what its frames signal to the guard. A signature that is one bit wrong is a
 * request AWS refuses, a token renewed twice or never is a bill or an outage, an address that is not refused is a leak
 * of a credential: no mutant lives. And its first user outside the models (#1400): `S3Driver`'s keys or role, what they
 * resolve to, the signed request and its one renewal.
 */
export function cloudAuthShard() {
  return {
    configFile: "vitest.mutation-cloud-auth.config.ts",
    mutate: [
      "src/cloud/*.ts",
      "src/models/calls/aws-event-stream-signals.ts",
      "src/storage/s3-driver.ts",
      "src/infrastructure/s3/{s3-answers,s3-auth,s3-client,s3-file-location,s3-transfer}.ts",
      // what ends a request that hangs, and what an erasure could not read (#1400)
      "src/infrastructure/{idle-timeout,problem-log,record-pauses,unreadable-records}.ts",
    ],
  };
}

/**
 * #1618: the native Bedrock drivers — the Converse wire (the turns, the tools, the four cache points, thinking and its
 * signatures, the files), the stream it reads, the usage it counts, the embeddings' dialects and the capabilities by id. What it sends and counts is what is billed: no mutant lives.
 */
export function bedrockShard() {
  return {
    configFile: "vitest.mutation-bedrock.config.ts",
    mutate: ["src/models/bedrock/*.ts"],
  };
}

/**
 * #1618: the native Azure OpenAI drivers — the URL of each mode and its deployment, the completion's wire, the stream it
 * reads (past the prompt-filter chunk), the usage with its cached tokens, the Entra bearer's retry, the capabilities by
 * the canonical name, the embeddings. What it sends and counts is what is billed: no mutant lives.
 */
export function azureShard() {
  return {
    configFile: "vitest.mutation-azure.config.ts",
    // review 0.1.4 Q2: the temperature a provider sends when none is set (Azure sends none)
    mutate: ["src/models/azure/*.ts", "src/models/sampling.ts"],
  };
}

/**
 * #1745: a model call's attempts over HTTP — the attempt runner (retries, the 429's pause, the breaker told of each
 * end), the circuit breaker, the provider's fetch (`resilientFetch`: the answer read under the attempt's timeout and
 * within the caller's bound, a refusal of an input), one attempt under its gate and timer, and the headers made anew for
 * each attempt (#1618: the per-attempt signing and the half-open probe it settles). A retry too many is a bill, a
 * breaker that never opens is an outage passed on, a body read whole is memory: no mutant lives.
 */
export function modelCallsShard() {
  return {
    configFile: "vitest.mutation-model-calls.config.ts",
    mutate: [
      "src/models/calls/attempt-runner.ts",
      "src/models/calls/model-call.ts",
      "src/models/calls/per-attempt.ts",
      "src/models/calls/input-refusal.ts",
      "src/models/calls/shared-room.ts",
      "src/models/circuit-breaker.ts",
      "src/models/resilient-fetch.ts",
    ],
  };
}

/**
 * #1626: the remote control plane's authentication, RBAC, admission, audit and wire helpers (split in #1609) — the
 * capability lattice, the principal's admission, the OIDC verifier, the issuer's key cache, the static bearer, body,
 * NDJSON, listener, and rate limit.
 */
export function controlPlaneAuthShard() {
  return {
    configFile: "vitest.mutation-control-plane.config.ts",
    mutate: [
      "src/http/control-plane/{admission-start,admission,audit,auth-result,authenticator.decorator,bearer-auth,bearer-header,body,config-value,dry-run,failure,instant,jwks-cache,jws,known-callers,listener,ndjson,oidc-claims,oidc-jwt,options,query,rate-limit,rbac,refusal,scope,target,tries,types}.ts",
    ],
  };
}

/**
 * #1626: the remote control plane's routes and change handling (split from `control-plane`, #1609) — every route file,
 * mutation input, change application, and `made-change.ts`.
 */
export function controlPlaneRoutesShard() {
  return {
    configFile: "vitest.mutation-control-plane-routes.config.ts",
    mutate: [
      "src/http/control-plane/{change,compact-execution,erase-failure,mutation-input,pause-override,route-types,routes,routes-erase,routes-executions-change,routes-experiments,routes-experiments-change,routes-holds,routes-pauses,routes-read,routes-reflection,routes-reflection-change,routes-schedules,routes-threads,thread-executions}.ts",
      // `made-change.ts`: which errors of a change it may answer as a refusal
      "src/core/made-change.ts",
    ],
  };
}

/** The secrets a cloud store rotates under the running application (#1619): the live cell, its verdicts, the rules of a start. */
export function environmentsSecretsShard() {
  return {
    configFile: "vitest.mutation-environments-secrets.config.ts",
    mutate: [
      "src/environments/secret.ts",
      "src/environments/secret-*.ts",
      "src/application/secret-rotation.ts",
      "src/application/secret-store-bindings.ts",
      "src/application/storage-rotating-secrets.ts",
      "src/application/secret-coordinates.ts",
      "src/application/storage-secret-values.ts",
    ],
  };
}

/**
 * The `rate-limits` shard (#1356) of `stryker.config.mjs`: the built-in rate limit stores — the slots a
 * provider's calls hold across instances, the windows and the pauses after a 429 — and the policy they apply.
 */
export function rateLimitsShard() {
  return {
    configFile: "vitest.mutation-rate-limits.config.ts",
    mutate: [
      "src/infrastructure/rate-limit.repository.ts",
      "src/infrastructure/sqlite/sqlite-rate-limit.repository.ts",
      "src/models/policies/rate-limit-policy.ts",
    ],
  };
}
