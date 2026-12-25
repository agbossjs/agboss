/** #1664, #1030: the `--since` the commands that read a window share. */
import { describe, expect, it } from "vitest";
import { sinceTimeOf } from "../../src/cli/time-options.js";

const NOW = new Date("2026-12-24T12:00:00.000Z");

describe("--since", () => {
  it.each([
    ["30m", "2026-12-24T11:30:00.000Z"],
    ["12h", "2026-12-24T00:00:00.000Z"],
    ["7d", "2026-12-17T12:00:00.000Z"],
    ["2w", "2026-12-10T12:00:00.000Z"],
    ["2026-12-01T00:00:00Z", "2026-12-01T00:00:00.000Z"],
  ])("%s is %s", (given, at) => {
    expect(sinceTimeOf("reflect summary", given, NOW).toISOString()).toBe(at);
  });

  it.each(["", "x7d", "7dx", "7y", "yesterday"])("refuses %o, naming the option", (given) => {
    expect(() => sinceTimeOf("reflect summary", given, NOW)).toThrow(
      "option --since needs an ISO 8601 time or a duration",
    );
  });
});
