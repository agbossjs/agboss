// The shard of the Gemini drivers (#1518): the wire, the service-account token and the accounting of the native Gemini
// client. A request that sends what the user did not ask, a token that is not renewed or is exchanged twice, a signature
// of another model sent back, a thinking token left out of the bill or a stream taken for complete when it was cut is a
// payment that is wrong: no mutant lives.

/**
 * The `gemini` shard (#1518): every file of `src/models/gemini/` whole — the URL and the request (what is sent: the
 * conversation, the tools, the thinking and its ceiling), the answer and its finish, the stream, the usage and cost in
 * the ledger's terms, the signature of a function call, the capabilities of a model by its name, the service-account key
 * and its RS256 assertion, the token and its single-flight renewal — and the reading of a Gemini event by the guard of
 * every streamed answer (`calls/event-stream.ts`, which also holds the signals of Gemini's events and the JSON readers
 * the driver shares: the root import loads that module anyway, and the driver itself loads on its first call).
 */
export function geminiShard() {
  return {
    configFile: "vitest.mutation-gemini.config.ts",
    mutate: ["src/models/gemini/*.ts", "src/models/calls/event-stream.ts"],
  };
}
