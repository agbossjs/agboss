import { crc32 } from "node:zlib";
import { mediaTypeEssenceOf } from "../../a2a/files/a2a-file-options.js";

/**
 * The bytes that stand for a kept file in a replay (#1683): the shortest ones of a media type that its media check accepts
 * (and, for a picture, that `sharp` decodes), with the seed in a part no reader shows, so one seed is one file.
 */

/** The bytes of a text: every fixed text of a stub is ASCII, a seed is a digest's hex or any text. */
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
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
const pngHead = (): Uint8Array =>
  hex(
    "89504e470d0a1a0a0000000d49484452000000010000000108020000009077" +
      "53de0000000c4944415408d7636060600000000400012734270a",
  );
const pngEnd = (): Uint8Array => hex("0000000049454e44ae426082");

/** A 1x1 baseline JPEG: after its start marker the stub's comment goes. */
const jpegBody = (): Uint8Array =>
  hex(
    "ffdb00430006040506050406060506070706080a100a0a09090a140e0f0c1017141818171416161a1d251f1a1b231c1616202c20232627292a29191f2d302d283025282928" +
      "ffdb0043010707070a080a130a0a13281a161a2828282828282828282828282828282828282828282828282828282828282828282828282828282828282828282828282828" +
      "ffc00011080001000103012200021101031101" +
      "ffc4001500010100000000000000000000000000000008ffc40014100100000000000000000000000000000000" +
      "ffc40014010100000000000000000000000000000000ffc40014110100000000000000000000000000000000" +
      "ffda000c03010002110311003f00950007ffd9",
  );

/** A 1x1 lossless WebP's `VP8L` chunk: the stub's `JUNK` chunk follows it. */
const webpChunk = (): Uint8Array => hex("5650384c0e0000002f00000000071011fd0f4444ff03");

/** A 1x1 GIF up to its trailer: the stub's comment extension goes before the trailer. */
const gifBody = (): Uint8Array =>
  hex("474946383961010001008000004c697100000021f90405000000002c00000000010001000002024c0100");
const gifTrailer = (): Uint8Array => hex("3b");

const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const named = joined(utf8(type), data);
  return joined(be32(data.byteLength), named, be32(crc32(named)));
};

function png(seed: string): Uint8Array {
  return joined(pngHead(), pngChunk("tEXt", utf8(`stub\u0000${seed}`)), pngEnd());
}

function jpeg(seed: string): Uint8Array {
  const text = utf8(seed);
  const comment = joined(
    hex("fffe"),
    Uint8Array.from([(text.byteLength + 2) >> 8, (text.byteLength + 2) & 0xff]),
    text,
  );
  return joined(hex("ffd8"), comment, jpegBody());
}

function webp(seed: string): Uint8Array {
  const text = utf8(seed);
  const junk = joined(
    utf8("JUNK"),
    le32(text.byteLength),
    text,
    text.byteLength % 2 === 0 ? new Uint8Array() : hex("00"),
  );
  const chunks = joined(webpChunk(), junk);
  return joined(utf8("RIFF"), le32(chunks.byteLength + 4), utf8("WEBP"), chunks);
}

function gif(seed: string): Uint8Array {
  // a comment extension holds sub-blocks of up to 255 bytes, ended by an empty one
  const text = utf8(seed).subarray(0, 255);
  const comment = joined(hex("21fe"), Uint8Array.from([text.byteLength]), text, hex("00"));
  return joined(gifBody(), comment, gifTrailer());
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
  const format = joined(utf8("fmt "), le32(16), hex("010001004401000088580100020010" + "00"));
  const samples = joined(utf8("data"), le32(data.byteLength), data);
  const body = joined(utf8("WAVE"), format, samples);
  return joined(utf8("RIFF"), le32(body.byteLength), body);
};

const isoMedia = (brand: string, seed: string): Uint8Array => {
  const box = joined(utf8("ftyp"), utf8(brand), be32(0), utf8(brand), utf8(seed));
  return joined(be32(box.byteLength + 4), box);
};

/**
 * What each checked media type's stub is made of (built per call, not at load: a mutant of a module's own
 * constants is run with every test, and no runner can tell which one catches it): the bytes its media check reads, then the seed. */
const stubsOf = (): Readonly<Record<string, (seed: string) => Uint8Array>> => ({
  "image/png": png,
  "image/jpeg": jpeg,
  "image/webp": webp,
  "image/gif": gif,
  "application/pdf": pdf,
  "audio/mpeg": (seed) => joined(utf8("ID3"), hex("0300000000000f"), utf8(seed)),
  "audio/mp3": (seed) => joined(utf8("ID3"), hex("0300000000000f"), utf8(seed)),
  "audio/wav": wav,
  "audio/x-wav": wav,
  "audio/ogg": (seed) => joined(utf8("OggS"), hex("0002"), utf8(seed)),
  "audio/flac": (seed) => joined(utf8("fLaC"), utf8(seed)),
  "audio/aac": (seed) => joined(hex("fff1"), utf8(seed)),
  "audio/mp4": (seed) => isoMedia("M4A ", seed),
  "audio/m4a": (seed) => isoMedia("M4A ", seed),
  "video/mp4": (seed) => isoMedia("isom", seed),
  "video/quicktime": (seed) => isoMedia("qt  ", seed),
  "video/webm": (seed) => joined(hex("1a45dfa3"), utf8(seed)),
  "video/x-matroska": (seed) => joined(hex("1a45dfa3"), utf8(seed)),
  "application/json": (seed) => utf8(JSON.stringify({ stub: seed })),
});

/**
 * The bytes that stand for a file of `mediaType`: they pass the media check of the type (and a picture decodes), and
 * differ with the seed. A type with no check of its own gets text.
 */
export function stubBytesForMediaType(mediaType: string, seed: string): Uint8Array {
  const essence = mediaTypeEssenceOf(mediaType);
  const stubs = stubsOf();
  const make = Object.hasOwn(stubs, essence) ? stubs[essence] : undefined;
  return make === undefined ? utf8(`stub:${seed}`) : make(seed);
}
