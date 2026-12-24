import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { S3Client, SystemClock, isS3RequestError } from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";
import type { GatesPolicy } from "../cli/gates-policy.js";
import type { SpendStore } from "./period-spend-ledger.js";

/**
 * The stores of the period spend ledger (#726): a folder of the project under `.agboss/` (`local-disk`) or a bucket every
 * runner shares (`s3`, through the core's own S3 calls — `If-None-Match: *` makes a create fail on an existing key, the
 * listing is strongly consistent). Credentials are the trusted process's `AWS_*` variables, never `gates.yaml`'s.
 */

/** The folder `local-disk` keeps the ledger in by default. */
export const DEFAULT_SPEND_PREFIX = ".agboss/eval-spend";

const unavailable = (why: string): CliError =>
  new CliError(
    "eval-blocked",
    "eval.spend-ledger-unavailable",
    `the period spend ledger is not reachable: ${why}`,
  );

/** No segment of `path` under `root` is a link: the gate never writes or reads through one. */
function refuseLinks(root: string, path: string): void {
  let at = root;
  for (const segment of path.split("/")) {
    at = join(at, segment);
    // a segment not made yet is no link: the create makes it a folder
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() === true)
      throw unavailable(`${path} passes through a link`);
  }
}

/** The records in files of the project, each created with `wx`: an existing file is never overwritten. */
export function localDiskStore(root: string): SpendStore {
  return {
    // async: a refusal is a rejection, as a bucket's is
    async create(key, body) {
      refuseLinks(root, key);
      const file = join(root, key);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, body, { flag: "wx" });
      return Promise.resolve();
    },
    async keys(prefix) {
      refuseLinks(root, prefix);
      let names: string[];
      try {
        names = readdirSync(join(root, prefix));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return Promise.resolve([]);
        throw unavailable(`${prefix} cannot be listed`);
      }
      return Promise.resolve(
        names.filter((name) => name.endsWith(".json")).map((name) => `${prefix}${name}`),
      );
    },
    read(key) {
      const file = join(root, key);
      return Promise.resolve(existsSync(file) ? readFileSync(file, "utf8") : undefined);
    },
  };
}

const decoder = new TextDecoder();

/** The records as objects of a bucket. */
export function s3Store(client: S3Client): SpendStore {
  const failed = (error: unknown): never => {
    if (isS3RequestError(error)) throw unavailable(error.message);
    throw error;
  };
  return {
    async create(key, body) {
      const created = await client
        .putIfAbsent(key, new TextEncoder().encode(body), {})
        .catch(failed);
      if (!created) throw unavailable(`${key} exists already`);
    },
    async keys(prefix) {
      const keys: string[] = [];
      try {
        for await (const key of client.keys(prefix)) keys.push(key);
      } catch (error) {
        failed(error);
      }
      return keys;
    },
    async read(key) {
      const bytes = await client.get(key).catch(failed);
      return bytes === undefined ? undefined : decoder.decode(bytes);
    },
  };
}

/** Where the ledger is, as the policy names it: the store and the prefix of its keys. */
export interface SpendLedgerPlace {
  readonly store: SpendStore;
  readonly prefix: string;
}

/** The ledger's place; a bucket without its region or credentials in the trusted environment is refused. */
export function spendLedgerOf(
  spendStore: NonNullable<GatesPolicy["spendStore"]>,
  root: string,
  env: NodeJS.ProcessEnv,
  fetcher: typeof fetch,
): SpendLedgerPlace {
  if (spendStore.kind === "local-disk")
    return { store: localDiskStore(root), prefix: spendStore.prefix ?? DEFAULT_SPEND_PREFIX };
  const region = spendStore.region ?? env.AWS_REGION;
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (region === undefined || accessKeyId === undefined || secretAccessKey === undefined)
    throw unavailable(
      "spendStore s3 needs its region (spendStore.region or AWS_REGION) and AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY in the process's environment",
    );
  const client = new S3Client(
    {
      bucket: spendStore.bucket,
      region,
      endpoint: spendStore.endpoint,
      auth: { kind: "credentials", keys: { accessKeyId, secretAccessKey } },
    },
    new SystemClock(),
    fetcher,
  );
  return { store: s3Store(client), prefix: spendStore.prefix ?? "agboss-eval-spend" };
}
