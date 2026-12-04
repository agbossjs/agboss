import { testService } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { CaseNotesService } from "../../../src/desk/services/case-notes.service.js";

describe("case-notes service", () => {
  it("keeps the earlier notes and adds one line for the turns it was given", async () => {
    const { output } = await testService(CaseNotesService).run((notes) =>
      notes.notesOf(
        ["1 earlier turn(s): a → b"],
        [{ start: "Where is order 7?", input: "", finish: "On its way", output: "" }],
      ),
    );

    expect(output).toEqual([
      "1 earlier turn(s): a → b",
      "1 earlier turn(s): Where is order 7? → On its way",
    ]);
  });
});
