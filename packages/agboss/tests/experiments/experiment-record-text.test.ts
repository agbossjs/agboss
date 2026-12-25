/** #1665: the text of a stored experiment is read by one rule, whichever store keeps it. */
import { describe, expect, it } from "vitest";
import { AGBossError, experimentRecordOfText } from "../../src/stores/index.js";
import { experimentOf } from "../../src/testing/contracts/experiment-data.js";

describe("#1665: the text of a stored experiment", () => {
  it("is read back as the record it was written from, its instants as dates", () => {
    const record = experimentOf("exp-text");

    expect(experimentRecordOfText(JSON.stringify(record))).toStrictEqual(record);
  });

  it("that is no experiment is refused, and the refusal says what was read", () => {
    const refusalOf = (text: string): unknown => {
      try {
        return experimentRecordOfText(text);
      } catch (error) {
        return error;
      }
    };

    for (const text of ["{}", "not json"]) {
      const refused = refusalOf(text);
      expect(refused, text).toBeInstanceOf(AGBossError);
      expect(String(refused), text).toContain("experiment");
    }
  });
});
