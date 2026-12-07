import { metadataOf, type FileMetadata } from "./file.repository.js";
import { parsedStoredJson } from "./stored-step.js";
import { StoredFileMetadata } from "./stored-file-schemas.js";

/** A file's metadata as kept on disk: JSON, its time as ISO 8601. */
export type StoredMetadata = Omit<FileMetadata, "createdAt"> & { readonly createdAt: string };

export const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT";
export const isTaken = (error: unknown): boolean =>
  typeof error === "object" && error !== null && Reflect.get(error, "code") === "EEXIST";

export const parsedOf = (text: string): FileMetadata => {
  // the fields a read needs are checked; the rest is what the store wrote
  const checked: unknown = parsedStoredJson({
    what: "a2a file metadata",
    text,
    schema: StoredFileMetadata,
  });
  const stored = checked as StoredMetadata;
  return metadataOf({ ...stored, createdAt: new Date(stored.createdAt) });
};
