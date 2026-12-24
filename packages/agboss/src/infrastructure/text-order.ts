/** Two texts as a store compares them: by their UTF-8 bytes, the order of the cursor and of the page alike. */
export const byBytes = (first: string, second: string): number =>
  Buffer.compare(Buffer.from(first), Buffer.from(second));
