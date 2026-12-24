/**
 * #1252 — `scripts/check-drain-bytes.mjs` (`npm run check:drain-bytes`, in `check:static`): a write
 * that waits for `drain` writes bytes (Node 24 stalls on a string, #1232). The planted code is built
 * from parts, so this file itself holds no drain listener.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runNode } from "../helpers/process.js";

const repo = new URL("../../../../", import.meta.url).pathname;
const scratch = mkdtempSync(join(tmpdir(), "agboss-check-drain-bytes-"));
const WRITER = "packages/agboss/src/a2a/server/a2a-sse-write.ts";

interface CheckDrainBytes {
  readonly findingsOf: (text: string, file: string) => readonly string[];
}
const { findingsOf } = (await import(
  join(repo, "scripts/check-drain-bytes.mjs")
)) as CheckDrainBytes;

const waitFor = (call: string, quote = '"'): string =>
  ["res.", call, "(", quote, "dr", "ain", quote, ", done);"].join("");

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("#1252: a drain-waiting writer outside writeSse", () => {
  it.each(["once", "on", "addListener", "prependOnceListener"])(
    "a `%s` listener in another file is found",
    (call) => {
      const [finding] = findingsOf(`${waitFor(call)}\n`, "packages/x/src/stream.ts");

      expect(finding).toContain("packages/x/src/stream.ts:1:");
      expect(finding).toContain("go through writeSse");
    },
  );

  it("an awaited events.once and a single-quoted listener are found too", () => {
    const awaited = ["await once(res, ", "'dr", "ain')"].join("");

    expect(findingsOf(`${awaited};\n`, "a.test.ts")).toHaveLength(1);
    expect(findingsOf(`${waitFor("once", "'")}\n`, "a.test.ts")).toHaveLength(1);
  });

  it("a file that never waits for it is clean, whatever it writes", () => {
    const emitted = ["res.emit(", '"dr', 'ain");'].join("");

    expect(findingsOf(`res.write("é".repeat(9));\n${emitted}\n`, "a.ts")).toEqual([]);
  });
});

describe("#1252: the one writer", () => {
  it("writing bytes passes", () => {
    const text = `${waitFor("once")}\nif (res.write(Buffer.from(chunk))) return;\n`;

    expect(findingsOf(text, WRITER)).toEqual([]);
  });

  it("writing a string fails, naming the line", () => {
    const text = `${waitFor("once")}\nif (res.write(chunk)) return;\n`;
    const [finding] = findingsOf(text, WRITER);

    expect(finding).toContain(`${WRITER}:2:`);
    expect(finding).toContain("write bytes");
  });
});

describe("#1617: the fetch bridge relays the event and writes nothing", () => {
  const BRIDGE = "packages/agboss/src/http/app-fetch-bridge.ts";

  it("the relay passes, and a string written in that file fails", () => {
    expect(findingsOf(`${waitFor("on")}\n`, BRIDGE)).toEqual([]);
    expect(findingsOf(`${waitFor("on")}\nres.write(chunk);\n`, BRIDGE)).toHaveLength(1);
  });
});

describe("#1252: the command", () => {
  const check = (root: string) => runNode([join(repo, "scripts/check-drain-bytes.mjs"), root]);

  it("this repository passes, exit 0", async () => {
    const ran = await check(repo);

    expect(ran.stderr).toBe("");
    expect(ran.status).toBe(0);
  });

  it("a planted drain-waiting writer fails, exit 1, naming the file and line", async () => {
    mkdirSync(join(scratch, "packages", "x", "src"), { recursive: true });
    writeFileSync(join(scratch, "packages", "x", "src", "stream.ts"), `\n${waitFor("once")}\n`);
    const ran = await check(scratch);

    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain("packages/x/src/stream.ts:2:");
  });
});
