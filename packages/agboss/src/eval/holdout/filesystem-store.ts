import { randomBytes } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../trust/canonical.js";
import { HoldoutStoreError, type HoldoutStore } from "./store.js";

/**
 * The built-in content-addressed store (#1468, decision 127): a directory — `AGBOSS_HOLDOUT_STORE` / `--holdout-store` —
 * outside the working tree, holding `bundles/<sha256>.jsonl` (immutable: the name is the digest of the content) and
 * `chain/<seq>.json` (one signed record a file, made with an atomic create-if-absent, so two runs that race for a number
 * cannot both have it). A link, or anything but a regular file, is not read.
 */

const DIGEST = /^[0-9a-f]{64}$/u;
const CHAIN_FILE = /^(\d{10})\.json$/u;

const codeOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;

/** The text of a regular file; undefined when there is none; a link or anything else fails. */
function readRegular(file: string): string | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new HoldoutStoreError("corrupt");
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof HoldoutStoreError) throw error;
    if (codeOf(error) === "ENOENT") return undefined;
    throw new HoldoutStoreError("unavailable");
  }
}

/** Writes `text` to `file` whole or not at all: to a name of its own, then into place. */
function writeWhole(
  directory: string,
  file: string,
  text: string,
  create: "link" | "rename",
): void {
  const temporary = join(directory, `.tmp-${randomBytes(8).toString("hex")}`);
  writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
  try {
    if (create === "link") linkSync(temporary, file);
    else renameSync(temporary, file);
  } finally {
    // after a link the temporary name is one more name of the same file; after a rename there is none
    try {
      unlinkSync(temporary);
    } catch {
      // renamed away, or already gone: nothing left to remove
    }
  }
}

/** A store call's work, as a promise: what it throws is its rejection. */
const settled = <T>(work: () => T): Promise<T> =>
  new Promise((resolve) => {
    resolve(work());
  });

/** What a failure of the file system is to the store: a reason and no text of its own. */
const unavailable = (): HoldoutStoreError => new HoldoutStoreError("unavailable");

/** The set of a digest. */
function readBundleOf(bundles: string, digest: string): string | undefined {
  if (!DIGEST.test(digest)) throw new HoldoutStoreError("corrupt");
  return readRegular(join(bundles, `${digest}.jsonl`));
}

/** Keeps a set under its digest: the text must be the text of that digest, so a name is never another content. */
function writeBundleOf(bundles: string, digest: string, text: string): void {
  if (!DIGEST.test(digest) || sha256Hex(text) !== digest) throw new HoldoutStoreError("corrupt");
  try {
    mkdirSync(bundles, { recursive: true, mode: 0o700 });
    writeWhole(bundles, join(bundles, `${digest}.jsonl`), text, "rename");
  } catch {
    throw unavailable();
  }
}

/** The chain's records in the order of their numbers, one a line. */
function readChainOf(chain: string): string {
  let names: string[];
  try {
    names = readdirSync(chain)
      .filter((name) => CHAIN_FILE.test(name))
      .sort();
  } catch (error) {
    if (codeOf(error) === "ENOENT") return "";
    throw unavailable();
  }
  const lines = names.map((name) => {
    const text = readRegular(join(chain, name));
    if (text === undefined) throw new HoldoutStoreError("corrupt");
    return text.trimEnd();
  });
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** Appends a record as number `seq`, only if no record has that number: the loser of a race gets `conflict`. */
function appendChainOf(chain: string, seq: number, line: string): void {
  if (!Number.isSafeInteger(seq) || seq < 0 || line.includes("\n"))
    throw new HoldoutStoreError("corrupt");
  try {
    mkdirSync(chain, { recursive: true, mode: 0o700 });
  } catch {
    throw unavailable();
  }
  try {
    writeWhole(chain, join(chain, `${String(seq).padStart(10, "0")}.json`), `${line}\n`, "link");
  } catch (error) {
    // the number is taken: a loser of the race, never a failure of the store
    throw new HoldoutStoreError(codeOf(error) === "EEXIST" ? "conflict" : "unavailable");
  }
}

/** The store of a directory. */
export function createFilesystemHoldoutStore(root: string): HoldoutStore {
  const bundles = join(root, "bundles");
  const chain = join(root, "chain");
  return {
    readBundle: (digest) => settled(() => readBundleOf(bundles, digest)),
    writeBundle: (digest, text) =>
      settled(() => {
        writeBundleOf(bundles, digest, text);
      }),
    readChain: () => settled(() => readChainOf(chain)),
    appendChain: (seq, line) =>
      settled(() => {
        appendChainOf(chain, seq, line);
      }),
  };
}
