/** Review 0.1.4: the names no detector is asked about are the fields of the framework's own events and records, all of them. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isFrameworkField } from "../../src/pii/framework-fields.js";

const TYPES = [
  "core/observability.ts",
  "flow/observers/execution-event.ts",
  "flow/runtime/records.ts",
  "flow/compensation.ts",
  "flow/runtime/execution-record.ts",
  "flow/runtime/child-records.ts",
  "finops/usage.ts",
  "core/error-record.ts",
  "models/messages.ts",
  "models/content.ts",
  "rag/types.ts",
  "app/interrupt-types.ts",
  "infrastructure/execution-hold.ts",
  "flow/context/execution-context.ts",
  "dto/summary-value.ts",
  "dto/standard/file.ts",
  "infrastructure/pause-record.ts",
  "channels/pause-contexts.ts",
];

const fieldsIn = (path: string): string[] =>
  [
    ...readFileSync(new URL(`../../src/${path}`, import.meta.url), "utf8").matchAll(
      /^\s+readonly "?(\$?[A-Za-z]+)"?\??:/gm,
    ),
  ].flatMap((match) => match[1] ?? []);

describe("the framework's field names", () => {
  it.each(TYPES)("hold every field of %s", (path) => {
    const fields = fieldsIn(path);
    expect(fields.length).toBeGreaterThan(0);
    // a name missing here belongs in `src/pii/framework-fields.ts`
    expect(fields.filter((field) => !isFrameworkField(field))).toEqual([]);
  });

  it("are no other name; a held file's key is the process's own", () => {
    expect(isFrameworkField("Alice")).toBe(false);
    expect(isFrameworkField("")).toBe(false);
    expect(isFrameworkField("$kept-0b8f8a52-3c1d-4f7e-9a51-6d2f0c9e7b13")).toBe(true);
    expect(isFrameworkField("$kept-Alice")).toBe(false);
    expect(isFrameworkField("x$kept-0b8f8a52-3c1d-4f7e-9a51-6d2f0c9e7b13")).toBe(false);
    expect(isFrameworkField("$kept-0b8f8a52-3c1d-4f7e-9a51-6d2f0c9e7b13x")).toBe(false);
  });
});
