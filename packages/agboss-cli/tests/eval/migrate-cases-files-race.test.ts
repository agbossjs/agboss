/** #1031: a JSONL text that no longer says what the reader of cases read is refused, not guessed. */
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const read = vi.hoisted(() => ({ result: {} as unknown }));
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  readDatasetRecords: () => read.result,
}));

const { readSource } = await import("../../src/eval/migrate-cases-files.js");

describe("a dataset that changed while it was read", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-migrate-race-")));
  writeFileSync(join(root, "a.jsonl"), '{"name":"a"}\n{"name":"b"}\n');
  writeFileSync(join(root, "a.yaml"), "- name: a\n");

  it("is refused for JSONL where the lines there are are not the records the reader read", () => {
    read.result = { records: [{ name: "a" }] };
    expect(readSource(join(root, "a.jsonl"), root)).toEqual({
      problem: "changed while it was read",
    });
    read.result = { records: [{ name: "a" }, { name: "b" }, { name: "c" }] };
    expect(readSource(join(root, "a.jsonl"), root)).toEqual({
      problem: "changed while it was read",
    });
  });

  it("is read as it is where the lines are the records, and the reader's own problem is passed on", () => {
    read.result = { records: [{ name: "a" }, { name: "b" }] };
    expect(readSource(join(root, "a.jsonl"), root)).toMatchObject({
      format: "jsonl",
      records: [{ name: "a" }, { name: "b" }],
    });
    read.result = { problem: "outside the project" };
    expect(readSource(join(root, "a.jsonl"), root)).toEqual({ problem: "outside the project" });
  });

  it("is not counted for YAML, which has no lines to match", () => {
    read.result = { records: [{ name: "a" }, { name: "b" }, { name: "c" }] };
    expect(readSource(join(root, "a.yaml"), root)).toMatchObject({ format: "yaml" });
  });
});
