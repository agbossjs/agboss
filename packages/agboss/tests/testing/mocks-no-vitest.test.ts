/**
 * #862: the eval path loads `testing/mocks.ts` in a project that has no `vitest` (a CI image, another
 * runner): the import must not fail, and only a `mockService` there says the peer is missing.
 */
import { describe, expect, it, vi } from "vitest";

describe("mockInstanceOf without the vitest peer", () => {
  it("imports fine and fails typed at the first mock", async () => {
    vi.resetModules();
    vi.doMock("vitest", () => {
      throw new Error("Cannot find package 'vitest'");
    });
    try {
      const { mockInstanceOf } = await import("../../src/testing/mocks.js");
      class Service {
        find(): string {
          return "x";
        }
      }
      expect(() => mockInstanceOf(Service)).toThrow(/needs the vitest peer dependency/);
    } finally {
      vi.doUnmock("vitest");
      vi.resetModules();
    }
  });
});
