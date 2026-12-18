import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { mediaTypeEssenceOf } from "../../a2a/files/a2a-file-options.js";
import { isDtoOrPlainObject, likeOriginal } from "../../dto/plain.js";
import { FilePayloadSource, type FileDto, type RedactedFile } from "../../dto/standard/file.js";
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

// --- the bytes -------------------------------------------------------------------------------------------------

const ascii = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "latin1"));
const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "utf8"));
const joined = (...parts: readonly Uint8Array[]): Uint8Array =>
  Uint8Array.from(Buffer.concat(parts));
const be32 = (value: number): Uint8Array => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return Uint8Array.from(out);
};
const le32 = (value: number): Uint8Array => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return Uint8Array.from(out);
};
const hex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));

/** A 1x1 PNG: signature, header, one pixel, end; the stub's text chunk goes before the end. */
const PNG_HEAD = hex(
  "89504e470d0a1a0a0000000d49484452000000010000000108020000009077" +
    "53de0000000c4944415408d7636060600000000400012734270a",
);
const PNG_END = hex("0000000049454e44ae426082");

/** A 1x1 baseline JPEG: after its start marker the stub's comment goes. */
const JPEG_BODY = hex(
  "ffdb00430006040506050406060506070706080a100a0a09090a140e0f0c1017141818171416161a1d251f1a1b231c1616202c20232627292a29191f2d302d283025282928" +
    "ffdb0043010707070a080a130a0a13281a161a2828282828282828282828282828282828282828282828282828282828282828282828282828282828282828282828282828" +
    "ffc00011080001000103012200021101031101" +
    "ffc4001500010100000000000000000000000000000008ffc40014100100000000000000000000000000000000" +
    "ffc40014010100000000000000000000000000000000ffc40014110100000000000000000000000000000000" +
    "ffda000c03010002110311003f00950007ffd9",
);

/** A 1x1 lossless WebP's `VP8L` chunk: the stub's `JUNK` chunk follows it. */
const WEBP_CHUNK = hex("5650384c0e0000002f00000000071011fd0f4444ff03");

/** A 1x1 GIF up to its trailer: the stub's comment extension goes before the trailer. */
const GIF_BODY = hex(
  "474946383961010001008000004c697100000021f90405000000002c00000000010001000002024c0100",
);
const GIF_TRAILER = hex("3b");

const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const named = joined(ascii(type), data);
  return joined(be32(data.byteLength), named, be32(crc32(named)));
};

function png(seed: string): Uint8Array {
  return joined(PNG_HEAD, pngChunk("tEXt", utf8(`stub\u0000${seed}`)), PNG_END);
}

function jpeg(seed: string): Uint8Array {
  const text = utf8(seed);
  const comment = joined(
    hex("fffe"),
    Uint8Array.from([(text.byteLength + 2) >> 8, (text.byteLength + 2) & 0xff]),
    text,
  );
  return joined(hex("ffd8"), comment, JPEG_BODY);
}

function webp(seed: string): Uint8Array {
  const text = utf8(seed);
  const junk = joined(
    ascii("JUNK"),
    le32(text.byteLength),
    text,
    text.byteLength % 2 === 0 ? new Uint8Array() : hex("00"),
  );
  const chunks = joined(WEBP_CHUNK, junk);
  return joined(ascii("RIFF"), le32(chunks.byteLength + 4), ascii("WEBP"), chunks);
}

function gif(seed: string): Uint8Array {
  // a comment extension holds sub-blocks of up to 255 bytes, ended by an empty one
  const text = utf8(seed).subarray(0, 255);
  const comment = joined(hex("21fe"), Uint8Array.from([text.byteLength]), text, hex("00"));
  return joined(GIF_BODY, comment, GIF_TRAILER);
}

function pdf(seed: string): Uint8Array {
  return utf8(
    [
      "%PDF-1.4",
      "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
      "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
      "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 3 3]>>endobj",
      `trailer<</Root 1 0 R/Size 4/ID[<${Buffer.from(seed).toString("hex")}><${Buffer.from(seed).toString("hex")}>]>>`,
      "%%EOF",
    ].join("\n"),
  );
}

const wav = (seed: string): Uint8Array => {
  const data = utf8(seed);
  const format = joined(ascii("fmt "), le32(16), hex("010001004401000088580100020010" + "00"));
  const samples = joined(ascii("data"), le32(data.byteLength), data);
  const body = joined(ascii("WAVE"), format, samples);
  return joined(ascii("RIFF"), le32(body.byteLength), body);
};

const isoMedia = (brand: string, seed: string): Uint8Array => {
  const box = joined(ascii("ftyp"), ascii(brand), be32(0), ascii(brand), utf8(seed));
  return joined(be32(box.byteLength + 4), box);
};

/** What each checked media type's stub is made of: the bytes its media check reads, then the seed. */
const STUBS: Readonly<Record<string, (seed: string) => Uint8Array>> = {
  "image/png": png,
  "image/jpeg": jpeg,
  "image/webp": webp,
  "image/gif": gif,
  "application/pdf": pdf,
  "audio/mpeg": (seed) => joined(ascii("ID3"), hex("0300000000000f"), utf8(seed)),
  "audio/mp3": (seed) => joined(ascii("ID3"), hex("0300000000000f"), utf8(seed)),
  "audio/wav": wav,
  "audio/x-wav": wav,
  "audio/ogg": (seed) => joined(ascii("OggS"), hex("0002"), utf8(seed)),
  "audio/flac": (seed) => joined(ascii("fLaC"), utf8(seed)),
  "audio/aac": (seed) => joined(hex("fff1"), utf8(seed)),
  "audio/mp4": (seed) => isoMedia("M4A ", seed),
  "audio/m4a": (seed) => isoMedia("M4A ", seed),
  "video/mp4": (seed) => isoMedia("isom", seed),
  "video/quicktime": (seed) => isoMedia("qt  ", seed),
  "video/webm": (seed) => joined(hex("1a45dfa3"), utf8(seed)),
  "video/x-matroska": (seed) => joined(hex("1a45dfa3"), utf8(seed)),
  "application/json": (seed) => utf8(JSON.stringify({ stub: seed })),
};

/**
 * The bytes that stand for a file of `mediaType`: they pass the media check of the type (and a picture decodes), and
 * differ with the seed. A type with no check of its own gets text.
 */
export function stubBytesForMediaType(mediaType: string, seed: string): Uint8Array {
  const essence = mediaTypeEssenceOf(mediaType);
  const make = Object.hasOwn(STUBS, essence) ? STUBS[essence] : undefined;
  return make === undefined ? utf8(`stub:${seed}`) : make(seed);
}

// --- the stubs of one replay -----------------------------------------------------------------------------------

/** The digest of some bytes, lower-case hex. */
const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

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
  /** The digest of each kept file by the digest of its stub: the keys of the kept transcriptions. */
  readonly #stubOfOriginal = new Map<string, string>();
  readonly #stored: StoredStub[] = [];

  constructor(private readonly tenantId: string) {}

  /** The stub of a kept file; one file is one stub however many times the record names it. */
  stubOf(file: RedactedFile): FileStub {
    const identity =
      file.sha256 ?? `${file.mediaType}|${file.filename ?? ""}|${String(file.sizeBytes ?? "")}`;
    const key = `${file.mediaType}|${file.filename ?? ""}|${identity}`;
    const known = this.#byIdentity.get(key);
    if (known !== undefined) return known;
    const seed = createHash("sha256")
      .update(`${this.tenantId}\u0000${identity}`)
      .digest("hex")
      .slice(0, 32);
    const bytes = stubBytesForMediaType(file.mediaType, seed);
    const made: FileStub = {
      mediaType: mediaTypeEssenceOf(file.mediaType),
      ...(file.filename === undefined ? {} : { filename: file.filename }),
      bytes,
      sha256: sha256Of(bytes),
    };
    this.#byIdentity.set(key, made);
    if (file.sha256 !== undefined) this.#stubOfOriginal.set(file.sha256, made.sha256);
    return made;
  }

  /** The file as the candidate is given it: its stub, inline (a replay's own execution owns no file yet). */
  inlineOf(file: RedactedFile): FileDto {
    const stub = this.stubOf(file);
    return {
      mediaType: stub.mediaType,
      ...(stub.filename === undefined ? {} : { filename: stub.filename }),
      sha256: stub.sha256,
      sizeBytes: stub.bytes.byteLength,
      inline: Buffer.from(stub.bytes).toString("base64"),
    };
  }

  /** The file as an earlier turn's line holds it: a stored file of that turn's execution. */
  storedOf(file: RedactedFile, ownerId: string): Plain {
    const stub = this.stubOf(file);
    const fileId = `shadow-${sha256Of(utf8(`${ownerId}\u0000${stub.sha256}`)).slice(0, 40)}`;
    if (!this.#stored.some((one) => one.fileId === fileId && one.ownerId === ownerId))
      this.#stored.push({ fileId, ownerId, stub });
    return {
      mediaType: stub.mediaType,
      ...(stub.filename === undefined ? {} : { filename: stub.filename }),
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
        const stub = this.#stubOfOriginal.get(key.slice(0, Math.max(at, 0)));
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
      ...(stub.filename === undefined ? {} : { filename: stub.filename }),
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
    const key = Object.keys(this.kept).find((one) => one.startsWith(prefix));
    return key === undefined ? undefined : this.kept[key];
  }
}
