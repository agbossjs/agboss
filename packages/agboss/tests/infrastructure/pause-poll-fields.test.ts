/** #1569: what a channel may name a polled candidate: 1 to 256 printable ASCII characters, no space. */
import { describe, expect, it } from "vitest";
import {
  checkedCandidateId,
  MAX_CANDIDATE_ID_LENGTH,
  MAX_REFUSED_CANDIDATES,
} from "../../src/infrastructure/pause-poll-fields.js";

describe("#1569 checkedCandidateId", () => {
  it("passes none and the ids of printable ASCII, at the edges of the range and the length", () => {
    expect(checkedCandidateId(undefined)).toBeUndefined();
    for (const id of ["1", "24819201", "!", "~", "a-b_c.d/e:f", "x".repeat(256)])
      expect(checkedCandidateId(id)).toBe(id);
  });

  it("refuses an empty, spaced, control, non-ASCII, too long or non-text id", () => {
    for (const id of ["", " ", "a b", "a\n", "\u007f", "\u0020x", "é", "x".repeat(257), "a\nb"])
      expect(() => checkedCandidateId(id), JSON.stringify(id)).toThrow(TypeError);
    for (const id of [null, 7, {}, ["a"]]) expect(() => checkedCandidateId(id)).toThrow(TypeError);
  });

  it("says what a candidateId is when it refuses one", () => {
    expect(() => checkedCandidateId("a b")).toThrow(
      new TypeError("a candidateId is 1 to 256 printable ASCII characters without a space"),
    );
  });

  it("names the caps", () => {
    expect([MAX_CANDIDATE_ID_LENGTH, MAX_REFUSED_CANDIDATES]).toEqual([256, 64]);
  });
});
