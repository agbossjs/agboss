import { testService } from "@agboss/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommitteeDeskService } from "../../../src/committee/services/committee-desk.service.js";

describe("committee-desk service", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("posts the contract on the standard error, with the pause its reply names", async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      written.push(String(text));
      return true;
    });

    await testService(CommitteeDeskService).run((desk) => {
      desk.post("Legal", "Supply agreement", "pause-1");
    });

    expect(written.join("")).toContain("[CONTRACT TO SIGN OFF: Legal] (pause pause-1)");
    expect(written.join("")).toContain("Supply agreement");
  });
});
