// The part of a mutation shard's incremental cache key that says under which conditions its cached results were made
// (#1367): the shard's own vitest config and Stryker limit. A change of another shard's tests or a split of another
// shard leaves this shard's results usable; a change of what it mutates is Stryker's own to see.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { readShards, ROOT } from "./mutation-shards.mjs";

const name = process.argv[2] ?? "";
const shard = (await readShards())[name];
if (shard === undefined) throw new Error(`no mutation shard "${name}"`);
const hash = createHash("sha256")
  .update(readFileSync(join(ROOT, shard.package, shard.configFile)))
  .update(readFileSync(join(ROOT, "scripts/stryker-timeouts-ms.mjs")))
  .update(String(shard.timeoutMs));
process.stdout.write(`${hash.digest("hex").slice(0, 32)}\n`);
