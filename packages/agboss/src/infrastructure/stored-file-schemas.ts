import { z } from "zod";

/**
 * What a file store's JSON holds at least, checked where it is read (#1230): a stored value that is JSON
 * of the wrong type (`null`, a number, an array) is `StoreError.UnreadableRecord`, never a `TypeError`
 * where a field is read. The rest of the fields is kept as it is.
 */

/** A file's metadata, its time as ISO 8601 text. */
export const StoredFileMetadata = z.looseObject({
  tenantId: z.string(),
  fileId: z.string(),
  ownerId: z.string(),
  createdAt: z.string(),
});

/** An index entry's body: the owner it is of. */
export const StoredFileOwner = z.looseObject({ tenantId: z.string(), ownerId: z.string() });

/** A completed owner's mark or index entry. */
export const StoredFileCompletion = z.looseObject({
  tenantId: z.string(),
  ownerId: z.string(),
  workflow: z.string(),
  completedAt: z.string(),
});

/** An expiry entry: the completion it ages from, and the file; none in the entry of an owner with no files left. */
export const StoredFileExpiry = z.looseObject({ fileId: z.string().optional() });
