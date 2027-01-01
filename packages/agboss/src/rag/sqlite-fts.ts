import { usd } from "../units/index.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SQLITE_FTS_DATA_MAP } from "./sqlite-fts-data-map.js";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { documentsIn, hashOf, keyOf, scopeOf } from "./sqlite-fts-key.js";
import { OncePerScope } from "./once-per-scope.js";
import { RagSource } from "./rag-source.js";
import type { RagCapabilities } from "./capabilities.js";
import { chunkMarkdown, ftsQuery } from "./sqlite-fts-chunks.js";
import { indexFingerprintOf } from "./sqlite-fts-fingerprint.js";
import { folderOf, type SqliteFtsDirectory } from "./sqlite-fts-directory.js";
import { deletedScope, writeScope } from "./sqlite-fts-write.js";
import { knownFilesOf } from "./sqlite-fts-schema.js";
import { openIndex } from "./sqlite-fts-open.js";
import {
  type RagScope,
  type RagDeleteOptions,
  type RagEmptyOptions,
  type RagIndexOptions,
  type RagIndexReport,
  type RagRetrieval,
  type RagRetrieveOptions,
  type RagScopeKey,
} from "./types.js";

/** Where the documents are and where the index lives. */
export interface SqliteFtsOptions {
  /**
   * The documents: one folder every scope shares (each scope indexes its own copy under its
   * (tenant, scope id) key), or a scope's own folder looked up by its key — `undefined` when the
   * scope has none. Look the folder up; never build a path from an id (an id may hold `/` or `..`).
   * For any scope but `RagScope.Shared` the folder MUST depend on the tenant: the source refuses
   * (fails closed, `rag.directory-not-tenant-keyed`) a callback that answers one folder for a
   * scope id in two tenants — at index time and at a scope's first use — so a callback keyed on
   * `scopeId` alone can never put two tenants' owner indexes in one directory.
   */
  readonly directory: SqliteFtsDirectory;
  /** The SQLite file of the index (created with its folder) — as the core's SQLite stores call it. */
  readonly path: string;
  /** Upper bound of a chunk, in characters (default 800). */
  readonly maxChunkLength?: number;
}

const DEFAULT_CHUNK_LENGTH = 800;

const scopeKind = (scope: RagScope | undefined): { readonly scope?: RagScope } =>
  scope === undefined ? {} : { scope };

/** One document as read from the folder: its text and the hash it is indexed at. */
interface ReadDocument {
  readonly source: string;
  readonly text: string;
  readonly hash: string;
}

const Hit = z.object({ id: z.string(), source: z.string(), text: z.string(), rank: z.number() });
const Count = z.object({ n: z.number() });

/**
 * Reference knowledge base: SQLite FTS5 full-text search ranked by BM25 over a folder of Markdown —
 * built into Node, no dependencies, no cost. Vector search would be another connector with the
 * same contract (e.g. sqlite-vec + an embeddings model). Every chunk is its scope's: a
 * retrieval reads, and an index writes, the scope it is given only — compared as given.
 *
 * A scope never indexed is indexed by its first retrieval on this instance (#818), once and whole
 * (one transaction): later retrievals only read, even when its folder has no documents. `agboss rag
 * index` (or `index()`) updates the index after the documents change — whole, in one transaction
 * too (#891): an interrupted run leaves the index it found.
 */
export class SqliteFtsRagSource extends RagSource {
  /** What the index file keeps (#1470, ADR-0037). */
  static readonly dataMap = SQLITE_FTS_DATA_MAP;

  /** What it serves (#1551): FTS5's BM25 only — no vectors, no filter; a dense or hybrid `@Rag` on it fails assembly. */
  static readonly capabilities: RagCapabilities = {
    lexical: ["bm25", "full-text"],
    dense: false,
    metadataFilter: false,
  };

  private db: DatabaseSync | undefined;
  /** The open in flight, shared by every caller until the connection is up (#1576). */
  private opening: Promise<DatabaseSync> | undefined;
  /** The declared scope of each key seen on a retrieval: a lazy first build asks its folder with it. */
  private readonly declared = new Map<string, RagScope>();
  /** Per scope, its first retrieval's look at the index on this instance — once (#818). */
  private readonly firstLook = new OncePerScope(async (key, signal) =>
    this.buildIfEmpty(await this.ready(), key, signal),
  );

  constructor(private readonly options: SqliteFtsOptions) {
    super();
  }

  /** Closes the index file's handle with the application. */
  onDestroy(): void {
    this.db?.close();
    this.db = undefined;
  }

  /**
   * The scope's index brought up to its folder whole or not at all (#891): every document is read
   * first, then every change — a changed document's chunks, a gone one's removal — is written in one
   * transaction on a connection of its own that gives the event loop back every few milliseconds
   * (`writeScope`): a Ctrl+C stops a long write at once, rolled back. An abort, an unreadable
   * document or a failure midway leaves the index as it was.
   */
  protected override async index({
    tenantId,
    scopeId,
    scope: declared,
    signal,
  }: RagIndexOptions): Promise<RagIndexReport> {
    const scope = {
      ...(tenantId === undefined ? {} : { tenantId }),
      ...(scopeId === undefined ? {} : { scopeId }),
      ...(declared === undefined ? {} : { scope: declared }),
    };
    const key = keyOf(scope);
    signal.throwIfAborted();
    const db = await this.ready();
    const known = knownFilesOf(db, key);
    const documents = await this.documentsOf(scope, signal);
    const changed = documents.filter(({ hash, source }) => known.get(source) !== hash);
    const sources = new Set(documents.map(({ source }) => source));
    const gone = [...known.keys()].filter((source) => !sources.has(source));
    signal.throwIfAborted();
    await writeScope(this.options.path, signal, {
      scopeId: key,
      put: changed.map(({ source, hash, text }) => ({
        source,
        hash,
        chunks: () => this.chunksOf(text),
      })),
      remove: gone,
    });
    const chunks = Count.parse(
      db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE scope_id = ?").get(key),
    ).n;
    return {
      documents: documents.length,
      chunks,
      skipped: documents.length - changed.length,
      costUsd: usd(0),
    };
  }

  /** The identity of what the index serves (#863): the digest of every indexed document, the chunk length and the schema version. */
  override async fingerprint(): Promise<string> {
    return indexFingerprintOf(
      await this.ready(),
      this.options.maxChunkLength ?? DEFAULT_CHUNK_LENGTH,
    );
  }

  /** Deletes the scope's passages and files, or every scope of the tenant's (#1471): one transaction; how many passages went. */
  protected override async deleteScope(options: RagDeleteOptions): Promise<number> {
    return deletedScope(await this.ready(), options);
  }

  /** Whether the scope has no indexed document, its first look at the folder taken: one look at the `files` key. */
  protected override async isEmpty(options: RagEmptyOptions): Promise<boolean> {
    const { db, key } = await this.looked(options);
    return this.fileCount(db, key) === 0;
  }

  protected override async retrieve(
    query: string,
    options: RagRetrieveOptions,
  ): Promise<RagRetrieval> {
    const { db, key } = await this.looked(options);
    const match = ftsQuery(query);
    if (match === undefined) return { results: [], costUsd: usd(0) };
    const hits = db
      .prepare(
        "SELECT id, source, text, bm25(chunks) AS rank FROM chunks WHERE chunks MATCH ? AND scope_id = ? ORDER BY rank LIMIT ?",
      )
      .all(match, key, options.topK)
      .map((row) => Hit.parse(row));
    return {
      results: hits.map((hit) => ({
        id: hit.id,
        source: hit.source,
        text: hit.text,
        score: -hit.rank,
      })),
      costUsd: usd(0),
    };
  }

  /** The index as a read of the scope finds it: a scope never indexed is built first, once per instance (#818). */
  private async looked(
    options: RagScopeKey & { readonly signal: AbortSignal },
  ): Promise<{ readonly db: DatabaseSync; readonly key: string }> {
    const { scope, signal } = options;
    const key = keyOf(options);
    signal.throwIfAborted();
    if (scope !== undefined) this.declared.set(key, scope);
    await this.firstLook.run(key, signal);
    signal.throwIfAborted();
    return { db: await this.ready(), key };
  }

  /**
   * A scope's first retrieval on this instance, when its index has nothing yet: every document read
   * first, then all written in one transaction — an abort, an unreadable file or a crash midway
   * leaves nothing, so the next look builds it whole (a partial index would read as built).
   */
  private async buildIfEmpty(db: DatabaseSync, key: string, signal: AbortSignal): Promise<void> {
    if (this.fileCount(db, key) > 0) return;
    const documents = await this.documentsOf(
      { ...scopeOf(key), ...scopeKind(this.declared.get(key)) },
      signal,
    );
    await writeScope(this.options.path, signal, {
      scopeId: key,
      // another connection (or run) may have built it meanwhile: its index stands
      onlyIfEmpty: true,
      put: documents.map(({ source, hash, text }) => ({
        source,
        hash,
        chunks: () => this.chunksOf(text),
      })),
      remove: [],
    });
  }

  /** Every document of the scope's folder, read whole before anything is written. */
  private async documentsOf(
    scope: RagScopeKey,
    signal: AbortSignal,
  ): Promise<readonly ReadDocument[]> {
    const folder = this.folderOf(scope);
    const documents: ReadDocument[] = [];
    for (const source of await documentsIn(folder)) {
      const text = await readFile(join(folder ?? "", source), "utf8");
      signal.throwIfAborted();
      documents.push({ source, text, hash: hashOf(text) });
    }
    return documents;
  }

  private fileCount(db: DatabaseSync, key: string): number {
    return Count.parse(db.prepare("SELECT COUNT(*) AS n FROM files WHERE scope_id = ?").get(key)).n;
  }

  private chunksOf(text: string): string[] {
    return chunkMarkdown(text, this.options.maxChunkLength ?? DEFAULT_CHUNK_LENGTH);
  }

  private folderOf(key: RagScopeKey): string | undefined {
    return folderOf(this.options.directory, key);
  }

  /**
   * The index's connection, opened once per instance (#1576): every caller waits for the one open in
   * flight (`openIndex` waits for another connection's lock); a failed open leaves nothing, the next
   * call opens again.
   */
  private async ready(): Promise<DatabaseSync> {
    if (this.db !== undefined) return this.db;
    this.opening ??= openIndex(this.options.path)
      .then((db) => (this.db = db))
      .finally(() => {
        this.opening = undefined;
      });
    return this.opening;
  }
}
