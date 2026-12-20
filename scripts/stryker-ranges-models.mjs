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
 * of a credential: no mutant lives.
 */
export function cloudAuthShard() {
  return {
    configFile: "vitest.mutation-cloud-auth.config.ts",
    mutate: ["src/cloud/*.ts", "src/models/calls/aws-event-stream-signals.ts"],
  };
}
