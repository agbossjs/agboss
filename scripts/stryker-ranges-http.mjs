// The mutation shard of the cloud HTTP adapter (#1617), apart from stryker-ranges.mjs, which holds the file-size limit.
/**
 * The `http-adapter` shard (#1617): `@agboss/core/http` — the probes of the application's health, the mounts and their paths,
 * the raw-body webhook, the drain in its order and the fetch bridge. A probe that answers 200 for an instance that must leave
 * rotation, a drain that closes the application before a webhook's background work is done, or a path that takes another
 * mount's request is an outage or a lost delivery: no mutant lives.
 */
export function httpAdapterShard() {
  return {
    configFile: "vitest.mutation-http-adapter.config.ts",
    mutate: [
      "src/http/app-fetch-{bridge,handler,request,sink}.ts",
      "src/http/app-http-{connections,drain,endpoints,handler,paths,probes,routes,serve,server,types,webhook}.ts",
      "src/http/stream-drain.ts",
      "src/http/index.ts",
    ],
  };
}
