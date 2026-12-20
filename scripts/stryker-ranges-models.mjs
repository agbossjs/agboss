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
    mutate: ["src/models/azure/*.ts"],
  };
}
