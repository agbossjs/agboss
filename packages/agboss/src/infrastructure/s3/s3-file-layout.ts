import { createHash } from "node:crypto";
import type { FileMetadata, FileOwner, FileOwnerCompletion } from "../file.repository.js";
import { days } from "../../units/index.js";
import { parsedStoredJson } from "../stored-step.js";
import {
  StoredFileCompletion,
  StoredFileExpiry,
  StoredFileMetadata,
  StoredFileOwner,
} from "../stored-file-schemas.js";

/**
 * How `S3FileRepository` lays its files out in a bucket (#859, #904): every key within what S3
 * and MinIO take — a segment at most 255 bytes, a key at most 1024 — for every valid id, and a
 * file's metadata in its object's body, never a header (user metadata is at most 2 KB there).
 *
 * An id is base64url (no id is ever a path of its own) cut into pieces of at most 254 characters,
 * each but the last ending with `.` (never a base64url character); one that would take more than
 * `MAX_ID_LENGTH` is its digest instead, `h.` + the base64url SHA-256 of its UTF-8 — decided by
 * the id alone, so every key of one tenant, owner or file names it the same way. With the prefix at
 * most `MAX_PREFIX_BYTES`, the longest key — an owner's index entry — stays within 1024 bytes.
 */

/** The longest piece of an id in a key: with its mark, a segment of 255 bytes. */
const PIECE = 254;

/** The most an id takes in a key; past it, its digest (45 characters). */
const MAX_ID_LENGTH = 300;

/** The width of a save's time in an owner's index key: sorted as text, in time order. */
export const TIME_WIDTH = 15;

/** The width of a UTC ISO 8601 time with milliseconds (`2026-01-05T09:00:00.000Z`), sorted as text in time order. */
export const ISO_WIDTH = 24;

/**
 * The longest prefix: the longest key below it — `completed/<workflow>/<time>/<tenant>/<owner>`,
 * `expires/<time>/<tenant>/<owner>/<file>` or an owner's index entry — leaves the rest of 1024.
 */
export const MAX_PREFIX_BYTES =
  1024 -
  Math.max(
    "owners/".length + 3 * MAX_ID_LENGTH + TIME_WIDTH + 3,
    "completed/".length + 3 * MAX_ID_LENGTH + ISO_WIDTH + 3,
    "expires/".length + 3 * MAX_ID_LENGTH + ISO_WIDTH + 3,
  );

const DIGEST = /^h\.[\w-]{43}$/;

/** An id's part in a key: its pieces, or its digest. */
export function segmentOf(text: string): string {
  const encoded = Buffer.from(text, "utf8").toString("base64url");
  const pieces: string[] = [];
  for (let at = 0; at < encoded.length; at += PIECE) pieces.push(encoded.slice(at, at + PIECE));
  const joined = pieces.join("./");
  if (joined.length <= MAX_ID_LENGTH) return joined;
  return `h.${createHash("sha256").update(text, "utf8").digest("base64url")}`;
}

/** The id a key's part names; `undefined` for a digest (the id is read from its entry's body). */
export const textOf = (segment: string): string | undefined =>
  DIGEST.test(segment)
    ? undefined
    : Buffer.from(segment.replaceAll("./", ""), "base64url").toString("utf8");

/** One id's part in a key, as `segmentOf` writes it. */
const ID = String.raw`(?:h\.[\w-]{43}|(?:[\w-]+\.\/)*[\w-]+)`;

/** An owner's index key below the prefix: `owners/<tenant>/<owner>/<saved at>/<file>`. */
const ENTRY = new RegExp(String.raw`^owners\/(${ID})\/(${ID})\/(\d+)\/(${ID})$`);

/** An owner's index entry as its key names it: its ids' parts and when its file was saved. */
export interface IndexEntry {
  readonly tenant: string;
  readonly owner: string;
  readonly savedAt: number;
  readonly file: string;
}

/** The entry a key below the prefix names; `undefined` for a key of no index entry. */
export function indexEntryOf(key: string): IndexEntry | undefined {
  const match = ENTRY.exec(key);
  if (match === null) return undefined;
  const [, tenant = "", owner = "", savedAt = "0", file = ""] = match;
  return { tenant, owner, savedAt: Number(savedAt), file };
}

/** A tenant's folder of the index, below the prefix. */
export const tenantOwnersOf = (tenantId: string): string => `owners/${segmentOf(tenantId)}/`;

/** An owner's folder of the index, below the prefix. */
export const ownerFolderOf = (owner: FileOwner): string =>
  `${tenantOwnersOf(owner.tenantId)}${segmentOf(owner.ownerId)}/`;

/** A file's index entry below the prefix. */
export const indexKeyOf = (file: FileMetadata): string =>
  `${ownerFolderOf(file)}${String(file.createdAt.getTime()).padStart(TIME_WIDTH, "0")}/${segmentOf(file.fileId)}`;

/** A file's object below the prefix, from its ids' parts. */
export const fileKeyOf = (tenant: string, file: string): string => `files/${tenant}/${file}`;

/** The folder of a tenant's files, below the prefix. */
export const tenantFilesOf = (tenantId: string): string => `files/${segmentOf(tenantId)}/`;

/** How the framework names a file: its owner's id, then its number or the hash of its bytes. */
const NAMED_BY_OWNER = /^(.+)\.(?:\d+|[\da-f]{64})$/s;

/**
 * The owners a file's part of a key may name (#1400): what stands before the last dot of its id, and before each
 * earlier one. `undefined`: the id does not tell — a digest, a copy the framework names by a hash (`history-<hash>`,
 * `redacted-<hash>`), a name of the caller's own — and only the file's metadata does.
 */
export function ownersNamedBy(file: string): readonly string[] | undefined {
  const named = NAMED_BY_OWNER.exec(textOf(file) ?? "")?.[1];
  if (named === undefined) return undefined;
  const parts = named.split(".");
  return parts.map((_part, n) => parts.slice(0, n + 1).join("."));
}

/** The folder of the objects that hold nothing: each is written and deleted to ask whether a delete removes (#1400). */
export const DELETE_PROBES_FOLDER = "agboss-delete-probe/";

/** The key of one erasure's probe: when it was written, and a name no other erasure's has. */
export const deleteProbeKeyOf = (writtenAt: Date, id: string): string =>
  `${DELETE_PROBES_FOLDER}${writtenAt.toISOString()}/${id}`;

/** Whether a URL's path carries `prefix` as it is: no `#`, `?`, `%XX`, `\\`, dot segment or line break in it. */
const isKeptByUrl = (prefix: string): boolean =>
  !prefix.includes("%") &&
  decodeURIComponent(new URL(`http://bucket/${prefix}`).pathname) === `/${prefix}`;

/**
 * What a prefix breaks, if anything: it must leave room for the longest key, and a URL must carry it as it is — else
 * the files are kept under other keys than the ones a listing asks for, and an erasure finds none.
 */
export function prefixProblemOf(prefix: string): string | undefined {
  const bytes = Buffer.byteLength(prefix, "utf8");
  if (bytes > MAX_PREFIX_BYTES)
    return `the S3 prefix is ${String(bytes)} bytes: at most ${String(MAX_PREFIX_BYTES)} keep every key within S3's 1024`;
  return isKeptByUrl(prefix)
    ? undefined
    : `the S3 prefix ${JSON.stringify(prefix)} is changed by a URL: use no "#", "?", "%", "\\", line break, or "." or ".." segment`;
}

/** A file's metadata as kept: JSON, its time as ISO 8601. */
export type StoredMetadata = Omit<FileMetadata, "createdAt"> & { readonly createdAt: string };

const NEWLINE = 0x0a;

/** A file's object: its metadata's JSON (no raw newline in it), a newline, then its bytes. */
export function objectBodyOf(stored: StoredMetadata, bytes: Uint8Array): Uint8Array {
  return Buffer.concat([Buffer.from(`${JSON.stringify(stored)}\n`, "utf8"), bytes]);
}

/** What the start of a file's object holds: its metadata, if the read reached its newline. */
export function storedMetadataOf(head: Uint8Array, key?: string): StoredMetadata | undefined {
  const end = head.indexOf(NEWLINE);
  if (end < 0) return undefined;
  // the fields a read needs are checked; the rest is what the store wrote
  const checked: unknown = parsedStoredJson({
    what: "a2a file metadata",
    ids: { key },
    text: Buffer.from(head.subarray(0, end)).toString("utf8"),
    schema: StoredFileMetadata,
  });
  return checked as StoredMetadata;
}

/** A file's bytes, from its whole object. */
export function fileBytesOf(body: Uint8Array): Uint8Array {
  return new Uint8Array(body.subarray(body.indexOf(NEWLINE) + 1));
}

/** An index entry's body: the owner it is of, so a digest's id is read back. */
export const entryBodyOf = (owner: FileOwner): Uint8Array =>
  Buffer.from(JSON.stringify({ tenantId: owner.tenantId, ownerId: owner.ownerId }), "utf8");

/** The owner an index entry's body names. */
export const ownerOfEntryBody = (body: Uint8Array, key?: string): FileOwner => {
  const parsed = parsedStoredJson({
    what: "a2a file index entry",
    ids: { key },
    text: Buffer.from(body).toString("utf8"),
    schema: StoredFileOwner,
  });
  return { tenantId: parsed.tenantId, ownerId: parsed.ownerId };
};

/** The folders of the index that is sorted by time: the completed owners, and the files with a ttl of their own. */
export const COMPLETED_FOLDER = "completed/";
export const EXPIRES_FOLDER = "expires/";

/** The folder of a workflow's completed owners of the index, below the prefix. */
export const completedFolderOf = (workflow: string): string =>
  `${COMPLETED_FOLDER}${segmentOf(workflow)}/`;

/** A completed owner's index entry (its key sorts by the time it completed), below the prefix. */
export const completedKeyOf = (completion: FileOwnerCompletion): string =>
  `${completedFolderOf(completion.workflow)}${completion.completedAt.toISOString()}/${segmentOf(completion.tenantId)}/${segmentOf(completion.ownerId)}`;

/** The folder of a tenant's marks of completed owners, below the prefix. */
export const completionFolderOf = (tenantId: string): string =>
  `completion/${segmentOf(tenantId)}/`;

/** The mark of a completed owner (the first moment is kept), below the prefix. */
export const completionMarkKeyOf = (owner: FileOwner): string =>
  `${completionFolderOf(owner.tenantId)}${segmentOf(owner.ownerId)}`;

/** In the place of a file's id, which is never one character of base64url: the owner's own entry. */
const NO_FILE = "-";

/** A file with a `ttl` of its own, in the index of when it is up: below the prefix. With no file, the entry of its owner. */
export const expiresKeyOf = (
  expiresAt: Date,
  owner: FileOwner,
  fileId: string | undefined,
): string =>
  `${EXPIRES_FOLDER}${expiresAt.toISOString()}/${segmentOf(owner.tenantId)}/${segmentOf(owner.ownerId)}/${fileId === undefined ? NO_FILE : segmentOf(fileId)}`;

/** The entry by which a sweep finds the completion of an owner with no files left, a day after it: no ttl speaks of one. */
export const emptyExpiryKeyOf = (completion: FileOwnerCompletion): string =>
  expiresKeyOf(new Date(completion.completedAt.getTime() + days(1)), completion, undefined);

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/;

/** The time a `completed/`, `expires/` or probe key names, as the text that sorts. */
export const isoOfKey = (key: string): string | undefined => ISO.exec(key)?.[0];

/** The tenant's part of a `completed/` or `expires/` key. */
export function tenantOfTimedKey(key: string): string | undefined {
  // the pieces of a long id end with a dot, the last one does not: the tenant's part ends at the first such
  const at = isoOfKey(key);
  if (at === undefined) return undefined;
  const pieces = key.slice(key.indexOf(at) + at.length + 1).split("/");
  const last = pieces.findIndex((piece) => !piece.endsWith("."));
  return pieces.slice(0, last + 1).join("/");
}

/** What a completed owner's mark and index entry hold. */
export const completionBodyOf = (completion: FileOwnerCompletion): Uint8Array =>
  Buffer.from(
    JSON.stringify({ ...completion, completedAt: completion.completedAt.toISOString() }),
    "utf8",
  );

/** The completion a mark or an index entry's body names. */
export function completionOfBody(body: Uint8Array, key?: string): FileOwnerCompletion {
  const parsed = parsedStoredJson({
    what: "file completion",
    ids: { key },
    text: Buffer.from(body).toString("utf8"),
    schema: StoredFileCompletion,
  });
  const { tenantId, ownerId, workflow } = parsed;
  return { tenantId, ownerId, workflow, completedAt: new Date(parsed.completedAt) };
}

/** An expiry entry's body: the file, and the completion it ages from. */
export const expiryBodyOf = (
  completion: FileOwnerCompletion,
  fileId: string | undefined,
): Uint8Array =>
  Buffer.from(
    JSON.stringify({ ...completion, completedAt: completion.completedAt.toISOString(), fileId }),
    "utf8",
  );

/** The file and the completion an expiry entry's body names. */
export function expiryOfBody(
  body: Uint8Array,
  key?: string,
): {
  readonly completion: FileOwnerCompletion;
  readonly fileId: string | undefined;
} {
  const completion = completionOfBody(body, key);
  const { fileId } = parsedStoredJson({
    what: "file expiry",
    ids: { key },
    text: Buffer.from(body).toString("utf8"),
    schema: StoredFileExpiry,
  });
  return { completion, fileId };
}
