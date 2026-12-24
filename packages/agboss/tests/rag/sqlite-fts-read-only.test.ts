/**
 * #1906: a process that only reads (`agboss mcp-cli --read-only`) takes the fingerprint of an index that is there and
 * current. It makes no index, rebuilds none and writes to none.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ragIdentityOf } from "../../src/eval/replay/world-rag.js";
import { RagIndexVersionError } from "../../src/rag/sqlite-fts-schema.js";
import { SqliteFtsRagSource } from "../../src/rag/sqlite-fts.js";
import { openStoragesForReading } from "../../src/storage/settings.js";
import { index, retrieve } from "./access.js";

const signal = new AbortController().signal;
const scope = { tenantId: "default", scopeId: "default", signal };
const digestOf = (path: string): string =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

/** A folder with one document, and where its index goes: a folder that is not there yet. */
function corpus(): { readonly directory: string; readonly path: string } {
  const directory = mkdtempSync(join(tmpdir(), "fts-read-"));
  writeFileSync(join(directory, "leave.md"), "Leave is twenty five days a year.");
  return { directory, path: join(directory, "index", "fts.sqlite") };
}

/** An index as `agboss rag index` leaves it, and its fingerprint. */
async function indexed(): Promise<ReturnType<typeof corpus> & { readonly fingerprint: string }> {
  const at = corpus();
  const source = new SqliteFtsRagSource(at);
  await index(source, scope);
  const fingerprint = await source.fingerprint();
  source.onDestroy();
  return { ...at, fingerprint };
}

/** An index file of an older version, with a row of its own. */
function olderIndex(): ReturnType<typeof corpus> {
  const { directory } = corpus();
  const path = join(directory, "fts.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE files (source TEXT PRIMARY KEY, hash TEXT NOT NULL);
    INSERT INTO files VALUES ('leave.md', 'old'); PRAGMA user_version = 2;`);
  db.close();
  return { directory, path };
}

/** The identity an eval reads of a knowledge base on this index: with no version of its own, its fingerprint or none. */
function identityOn(at: ReturnType<typeof corpus>): Promise<string | undefined> {
  class Handbook extends SqliteFtsRagSource {
    constructor() {
      super(at);
    }
  }
  return ragIdentityOf(Handbook);
}

describe("an index in a process that only reads", () => {
  let release: () => void = () => undefined;
  afterEach(() => {
    release();
  });

  it("that is missing is not made, nor its folder: the knowledge base has no identity", async () => {
    const at = corpus();
    release = openStoragesForReading();

    expect(await identityOn(at)).toBeUndefined();
    expect(existsSync(dirname(at.path))).toBe(false);
  });

  it("of an older version keeps its rows: the knowledge base has no identity", async () => {
    const at = olderIndex();
    const files = readdirSync(at.directory);
    const before = digestOf(at.path);
    release = openStoragesForReading();

    expect(await identityOn(at)).toBeUndefined();
    expect(digestOf(at.path)).toBe(before);
    expect(readdirSync(at.directory)).toEqual(files);
  });

  it("of an older version is refused by name, with what to run", async () => {
    release = openStoragesForReading();

    const refused = new SqliteFtsRagSource(olderIndex()).fingerprint();

    await expect(refused).rejects.toBeInstanceOf(RagIndexVersionError);
    await expect(refused).rejects.toThrow("agboss rag index");
  });

  it("that is current gives the fingerprint and the passages it always gave", async () => {
    const at = await indexed();
    const identity = await identityOn(at);
    const before = digestOf(at.path);
    release = openStoragesForReading();
    const source = new SqliteFtsRagSource(at);

    expect(await identityOn(at)).toBe(identity);
    expect(await source.fingerprint()).toBe(at.fingerprint);
    const { results } = await retrieve(source, "leave", { ...scope, topK: 5 });
    expect(results.map(({ text }) => text)).toEqual(["Leave is twenty five days a year."]);
    source.onDestroy();
    expect(digestOf(at.path)).toBe(before);
  });

  it("is not built by the first retrieval of a scope it does not hold: SQLite refuses the write", async () => {
    const at = await indexed();
    const before = digestOf(at.path);
    release = openStoragesForReading();
    const source = new SqliteFtsRagSource(at);

    await expect(
      retrieve(source, "leave", { ...scope, scopeId: "another", topK: 5 }),
    ).rejects.toThrow(/readonly/u);
    source.onDestroy();
    expect(digestOf(at.path)).toBe(before);
  });
});
