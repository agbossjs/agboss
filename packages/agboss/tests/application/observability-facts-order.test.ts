import { afterEach, describe, expect, it, vi } from "vitest";
import { applicationOf } from "../../src/application/assemble.js";
import { observabilityFactsOf } from "../../src/application/observability-facts.js";
import { localeOrderApplication } from "../fixtures/locale-order/application.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the names generated files are made of", () => {
  it("#1757: are not sorted by the locale of the process, for a check compares the files", async () => {
    const assembled = await applicationOf(localeOrderApplication().app);
    const byLocale = vi.spyOn(String.prototype, "localeCompare");

    const { workflows } = observabilityFactsOf(assembled);

    expect(workflows.map((one) => one.name)).toEqual([
      "choose-workflow",
      "notes-workflow",
      "pick-workflow",
      "queue-workflow",
      "queued-note-workflow",
    ]);
    expect(byLocale).not.toHaveBeenCalled();
  });
});
