import { createHash } from "node:crypto";
import { mediaTypeEssenceOf } from "../../a2a/files/a2a-file-options.js";
import { isDtoOrPlainObject, likeOriginal } from "../../dto/plain.js";
import { FilePayloadSource, type FileDto, type RedactedFile } from "../../dto/standard/file.js";
import { stubBytesForMediaType } from "./shadow-file-bytes.js";
import { bytes as byteSize } from "../../units/index.js";
import type { FileRepository } from "../../infrastructure/file.repository.js";

/**
 * The files of a kept execution in a replay (#1683, #1586 AC2): a record keeps a file as `RedactedFile` — its
 * metadata and the kind of place its bytes were in, never the bytes — so a replay gives the candidate a stub of each:
 * the shortest bytes of its media type that its checks accept (a signature the media check reads, a picture `sharp`
 * decodes), made from the file's own digest, so one kept file is one stub and two different ones are two. A stub is
 * never padded to the size production had.
 *
 * What the stubs reach the replay by: the record's own files (its input, a boundary call's arguments and answers) as
 * inline `FileDto`s; a file of an earlier turn of the thread as a stored file of that turn's execution (what a history
 * file is read from); the kept transcriptions with the digest of the stub in the place of the original's.
 */

type Plain = Readonly<Record<string, unknown>>;

const SOURCES: ReadonlySet<unknown> = new Set(Object.values(FilePayloadSource));
const SOURCE_KEYS = ["fileId", "inline", "url"] as const;

/** Whether a value is a file as a record keeps it: metadata and a source, none of what leads to bytes. */
export function isRedactedFile(value: unknown): value is RedactedFile {
  if (!isDtoOrPlainObject(value) || typeof value.mediaType !== "string") return false;
  return SOURCES.has(value.source) && SOURCE_KEYS.every((key) => !(key in value));
}

// --- the stubs of one replay -----------------------------------------------------------------------------------

/** A name as a part of an object that has one: no key for a file with none. */
function nameOf(filename: string | undefined): { readonly filename?: string } {
  return filename === undefined ? {} : { filename };
}

/** The digest of some bytes, lower-case hex. */
const sha256Of = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

/** One stub: the bytes a kept file stands for in the replay. */
export interface FileStub {
  readonly mediaType: string;
  readonly filename?: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

/** A stub that a replay's file store holds, under the execution of the earlier turn that owned the file. */
export interface StoredStub {
  readonly fileId: string;
  readonly ownerId: string;
  readonly stub: FileStub;
}

/** The deepest value a walk goes into. */
const MAX_DEPTH = 64;

/**
 * The stubs of the files of one replay's tenant, made as the replay's record is walked. A file's identity is its
 * digest when it kept one, else its metadata (two files a record cannot tell apart are one).
 */
export class ShadowFileStubs {
  readonly #byIdentity = new Map<string, FileStub>();
  /** The digest of the stub of each kept file by the file's identity (its own digest, the one a transcription's key starts with). */
  readonly #stubOfIdentity = new Map<string, string>();
  readonly #stored: StoredStub[] = [];

  constructor(private readonly tenantId: string) {}

  /** The stub of a kept file; one file is one stub however many times the record names it. */
  stubOf(file: RedactedFile): FileStub {
    const identity = file.sha256 ?? JSON.stringify([file.mediaType, file.filename, file.sizeBytes]);
    const key = JSON.stringify([file.mediaType, file.filename, identity]);
    const known = this.#byIdentity.get(key);
    if (known !== undefined) return known;
    const seed = sha256Of(`${this.tenantId}\u0000${identity}`).slice(0, 32);
    const bytes = stubBytesForMediaType(file.mediaType, seed);
    const made: FileStub = {
      mediaType: mediaTypeEssenceOf(file.mediaType),
      ...nameOf(file.filename),
      bytes,
      sha256: sha256Of(bytes),
    };
    this.#byIdentity.set(key, made);
    this.#stubOfIdentity.set(identity, made.sha256);
    return made;
  }

  /** The file as the candidate is given it: its stub, inline (a replay's own execution owns no file yet). */
  inlineOf(file: RedactedFile): FileDto {
    const stub = this.stubOf(file);
    return {
      mediaType: stub.mediaType,
      ...nameOf(stub.filename),
      sha256: stub.sha256,
      sizeBytes: stub.bytes.byteLength,
      inline: Buffer.from(stub.bytes).toString("base64"),
    };
  }

  /** The file as an earlier turn's line holds it: a stored file of that turn's execution. */
  storedOf(file: RedactedFile, ownerId: string): Plain {
    const stub = this.stubOf(file);
    const fileId = `shadow-${sha256Of(`${ownerId}\u0000${stub.sha256}`).slice(0, 40)}`;
    if (!this.#stored.some((one) => one.fileId === fileId))
      this.#stored.push({ fileId, ownerId, stub });
    return {
      mediaType: stub.mediaType,
      ...nameOf(stub.filename),
      fileId,
      sha256: stub.sha256,
      sizeBytes: stub.bytes.byteLength,
    };
  }

  /** The value with every kept file in it as an inline stub. */
  rehydrated<T>(value: T): T {
    return mappedFiles(value, (file) => this.inlineOf(file)) as T;
  }

  /** The value of an earlier turn with its files that a turn line holds (stored, by url) as stored stubs of `ownerId`. */
  rehydratedTurn<T>(value: T, ownerId: string): T {
    return mappedFiles(value, (file) =>
      file.source === FilePayloadSource.Inline ? file : this.storedOf(file, ownerId),
    ) as T;
  }

  /** What the replay's file store must hold. */
  get stored(): readonly StoredStub[] {
    return this.#stored;
  }

  /**
   * Kept transcriptions with the digest of the stub where the original's was: a key is `<sha256>:<transcriber>:…`
   * (`transcriptKeyOf`), and a file the walk never met keeps its key (it cannot be asked for).
   */
  remappedTranscripts(
    transcripts: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> {
    return Object.fromEntries(
      Object.entries(transcripts).map(([key, text]) => {
        const at = key.indexOf(":");
        const stub = this.#stubOfIdentity.get(key.slice(0, Math.max(at, 0)));
        return [stub === undefined ? key : `${stub}${key.slice(at)}`, text];
      }),
    );
  }
}

/** A value with every kept file in it through `onFile`; anything else as it is. */
function mappedFiles(value: unknown, onFile: (file: RedactedFile) => unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return value;
  if (Array.isArray(value))
    return value.map((item: unknown) => mappedFiles(item, onFile, depth + 1));
  if (!isDtoOrPlainObject(value)) return value;
  if (isRedactedFile(value)) return onFile(value);
  return likeOriginal(
    value,
    Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mappedFiles(item, onFile, depth + 1)]),
    ),
  );
}

/** Saves the stored stubs of a replay under their owners: the earlier turns' files, ready to be read as history files. */
export async function seedStoredStubs(
  store: FileRepository,
  tenant: { readonly tenantId: string; readonly now: Date },
  stubs: readonly StoredStub[],
): Promise<void> {
  for (const { fileId, ownerId, stub } of stubs)
    await store.save({
      tenantId: tenant.tenantId,
      fileId,
      ownerId,
      mediaType: stub.mediaType,
      ...nameOf(stub.filename),
      sha256: stub.sha256,
      sizeBytes: byteSize(stub.bytes.byteLength),
      createdAt: tenant.now,
      bytes: stub.bytes,
    });
}

/**
 * The kept transcriptions of a replay by the digest of the stub they were remapped to: what a frozen `FileTranscriber`
 * answers from, so a file whose transcription production kept is not transcribed (and paid for) again.
 */
export class ShadowTranscripts {
  constructor(private readonly kept: Readonly<Record<string, string>>) {}

  /** The kept text of the file with this stub digest, from the transcriber that starts its key's rest with `transcriber`. */
  find(sha256: string, transcriber: string): string | undefined {
    const prefix = `${sha256}:${transcriber}`;
    return Object.entries(this.kept).find(([key]) => key.startsWith(prefix))?.[1];
  }
}
