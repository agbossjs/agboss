/**
 * #863: the runtime identity of a project whose `@agboss/core` the project does not resolve and the CLI does not ship either:
 * the core version is left out, never guessed.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/skills/source.js", () => ({ skillsSourceOf: () => undefined }));

const { runtimeIdentityOf } = await import("../../src/eval/runtime-identity.js");

describe("runtimeIdentityOf where no core is found", () => {
  it("has no core version, and nothing else of the project's either where it has no lockfile", () => {
    expect(runtimeIdentityOf(mkdtempSync(join(tmpdir(), "agboss-ri-")))).toStrictEqual({});
  });
});
