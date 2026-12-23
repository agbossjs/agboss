/**
 * #1624 AC5: what may be said of an error a driver threw: its `code` or its class name, never its message (a message can
 * carry the connection URL with its password).
 */
import { describe, expect, it } from "vitest";
import { reasonOf } from "../../src/operator/redact.js";

const named = (name: unknown, code?: unknown): object => ({
  name,
  code,
  message: "pg://u:pw@h/db",
});

describe("AC5: reasonOf", () => {
  it("AC5: a value that is no object has no reason to give", () => {
    expect([reasonOf(undefined), reasonOf(null), reasonOf("pg://u:pw@h"), reasonOf(7)]).toEqual([
      "an error",
      "an error",
      "an error",
      "an error",
    ]);
  });

  it("AC5: a code of word characters, dots and dashes is the reason; the message is never", () => {
    expect(reasonOf(named("Error", "ECONNREFUSED"))).toBe("ECONNREFUSED");
    expect(reasonOf(named("Error", "store.unreachable-1"))).toBe("store.unreachable-1");
  });

  it("AC5: a code is 1 to 64 characters with no other character in it", () => {
    expect(reasonOf(named("Fallback", "a".repeat(64)))).toBe("a".repeat(64));
    expect(reasonOf(named("Fallback", "a".repeat(65)))).toBe("Fallback");
    expect(reasonOf(named("Fallback", ""))).toBe("Fallback");
    expect(reasonOf(named("Fallback", "ok code"))).toBe("Fallback");
    expect(reasonOf(named("Fallback", "pg://u:pw@h"))).toBe("Fallback");
    expect(reasonOf(named("Fallback", "ok\nmore"))).toBe("Fallback");
    expect(reasonOf(named("Fallback", "\nok"))).toBe("Fallback");
    expect(reasonOf(named("Fallback", 42))).toBe("Fallback");
  });

  it("AC5: with no usable code, the class name of 1 to 64 word characters is the reason", () => {
    expect(reasonOf(named("PostgresError"))).toBe("PostgresError");
    expect(reasonOf(named("a".repeat(64)))).toBe("a".repeat(64));
    expect([
      reasonOf(named("a".repeat(65))),
      reasonOf(named("")),
      reasonOf(named("Pg Error")),
      reasonOf(named("Pg.Error")),
      reasonOf(named("Pg-Error")),
      reasonOf(named("Pg\nError")),
      reasonOf(named("\nPg")),
      reasonOf(named(3)),
      reasonOf({}),
    ]).toEqual(Array.from({ length: 9 }, () => "an error"));
  });
});
