/**
 * #1356 (files-pii mutation shard): a policy declared where the caller's file cannot be told has no `source`, not
 * a `source` that is undefined.
 */
import { describe, expect, it, vi } from "vitest";
import { FilePolicy, filePolicyMetaOf } from "../../src/files/file-policy.js";

vi.mock("../../src/components/call-site.js", () => ({ callerFile: () => undefined }));

describe("#1356: a policy with no known file", () => {
  it("has no source key at all", () => {
    @FilePolicy({ maxFiles: 2 })
    class Anonymous {}

    const meta = filePolicyMetaOf(Anonymous);

    expect(meta).toBeDefined();
    expect("source" in (meta ?? {})).toBe(false);
  });
});
