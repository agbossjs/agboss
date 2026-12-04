import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../../src/trust/canonical.js";
import {
  canarySweep,
  carriesCanary,
  carriesCanaryBytes,
  createFilesystemHoldoutStore,
  HoldoutStoreError,
} from "../../../src/eval/holdout/index.js";

const dirOf = (): string => mkdtempSync(join(tmpdir(), "agboss-holdout-store-"));
const failure = async (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "none",
    (error: unknown) => (error instanceof HoldoutStoreError ? error.reason : "other"),
  );

describe("#1468: the content-addressed filesystem store", () => {
  it("keeps a set under its digest and gives back exactly it", async () => {
    const root = dirOf();
    const store = createFilesystemHoldoutStore(root);
    const text = '{"name":"a"}\n';
    const digest = sha256Hex(text);
    expect(await store.readBundle(digest)).toBeUndefined();
    await store.writeBundle(digest, text);
    expect(await store.readBundle(digest)).toBe(text);
    // the same set again is the same file; no temporary name is left
    await store.writeBundle(digest, text);
    expect(readdirSync(join(root, "bundles"))).toEqual([`${digest}.jsonl`]);
  });

  it("refuses text that is not the text of the digest, and a digest that is no digest", async () => {
    const store = createFilesystemHoldoutStore(dirOf());
    expect(await failure(store.writeBundle(sha256Hex("a"), "b"))).toBe("corrupt");
    for (const bad of ["../../etc/passwd", "ABC", "a".repeat(63), `${"a".repeat(63)}/`, ""]) {
      expect(await failure(store.readBundle(bad))).toBe("corrupt");
      expect(await failure(store.writeBundle(bad, "x"))).toBe("corrupt");
    }
  });

  it("is never made to read a link, or anything that is not a regular file", async () => {
    const root = dirOf();
    const store = createFilesystemHoldoutStore(root);
    const secret = join(root, "outside.txt");
    writeFileSync(secret, "secret");
    mkdirSync(join(root, "bundles"), { recursive: true });
    const digest = "a".repeat(64);
    symlinkSync(secret, join(root, "bundles", `${digest}.jsonl`));
    expect(await failure(store.readBundle(digest))).toBe("corrupt");
    const folder = "b".repeat(64);
    mkdirSync(join(root, "bundles", `${folder}.jsonl`));
    expect(await failure(store.readBundle(folder))).toBe("corrupt");
  });

  it("appends a record under a number once, and a loser of the race gets `conflict`", async () => {
    const root = dirOf();
    const store = createFilesystemHoldoutStore(root);
    expect(await store.readChain()).toBe("");
    await store.appendChain(0, '{"a":1}');
    expect(await failure(store.appendChain(0, '{"a":2}'))).toBe("conflict");
    await store.appendChain(1, '{"a":3}');
    expect(await store.readChain()).toBe('{"a":1}\n{"a":3}\n');
    expect(readdirSync(join(root, "chain"))).toEqual(["0000000000.json", "0000000001.json"]);
    expect(readFileSync(join(root, "chain", "0000000000.json"), "utf8")).toBe('{"a":1}\n');
  });

  it("lets exactly one of many writers take a number", async () => {
    const store = createFilesystemHoldoutStore(dirOf());
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, n) =>
        failure(store.appendChain(0, `{"writer":${String(n)}}`)),
      ),
    );
    expect(results.filter((one) => one === "none")).toHaveLength(1);
    expect(results.filter((one) => one === "conflict")).toHaveLength(19);
    expect((await store.readChain()).split("\n").filter(Boolean)).toHaveLength(1);
  });

  it("refuses a record that is not one line, and a number that is no place", async () => {
    const store = createFilesystemHoldoutStore(dirOf());
    expect(await failure(store.appendChain(0, "a\nb"))).toBe("corrupt");
    for (const seq of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])
      expect(await failure(store.appendChain(seq, "x"))).toBe("corrupt");
  });

  it("reads the chain in the order of its numbers, and a record that is no file is no chain", async () => {
    const root = dirOf();
    const store = createFilesystemHoldoutStore(root);
    await store.appendChain(10, "ten");
    await store.appendChain(2, "two");
    expect(await store.readChain()).toBe("two\nten\n");
    mkdirSync(join(root, "chain", "0000000003.json"));
    expect(await failure(store.readChain())).toBe("corrupt");
    writeFileSync(join(root, "chain", "stray.txt"), "ignored");
  });

  it("is unavailable, with no path or message of its own, where the directory cannot be made", async () => {
    const root = dirOf();
    writeFileSync(join(root, "chain"), "a file where the folder should be");
    const store = createFilesystemHoldoutStore(root);
    const error = await store.appendChain(0, "x").catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(HoldoutStoreError);
    expect((error as HoldoutStoreError).reason).toBe("unavailable");
    expect((error as Error).message).toBe("the holdout store failed (unavailable)");
    expect(await failure(store.readChain())).toBe("unavailable");
  });
});

describe("#1468: the canary sweep", () => {
  const MARK = 'CANARY-12ab/"q" é';

  it("finds the marker in every form a text can carry it and reports where, never what", () => {
    const root = dirOf();
    const bytes = Buffer.from(MARK);
    writeFileSync(join(root, "plain.txt"), `before ${MARK} after`);
    writeFileSync(join(root, "json.json"), JSON.stringify({ x: MARK }));
    writeFileSync(join(root, "uri.log"), encodeURIComponent(MARK));
    writeFileSync(join(root, "b64.txt"), bytes.toString("base64"));
    writeFileSync(join(root, "b64u.txt"), bytes.toString("base64url"));
    writeFileSync(join(root, "hex.txt"), bytes.toString("hex"));
    writeFileSync(
      join(root, "binary.bin"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), bytes, Buffer.from([0x00])]),
    );
    mkdirSync(join(root, "nested", "deep"), { recursive: true });
    writeFileSync(
      join(root, "nested", "deep", "cache.json"),
      `{"k":"${MARK.replaceAll('"', '\\"')}"}`,
    );
    writeFileSync(join(root, "clean.txt"), "nothing here");
    expect(canarySweep([root], [MARK], root)).toEqual([
      "b64.txt",
      "b64u.txt",
      "binary.bin",
      "hex.txt",
      "json.json",
      "nested/deep/cache.json",
      "plain.txt",
      "uri.log",
    ]);
  });

  it("sweeps for several markers, and finds none in a clean tree", () => {
    const root = dirOf();
    writeFileSync(join(root, "a.txt"), "second-marker");
    expect(canarySweep([root], ["first-marker", "second-marker"], root)).toEqual(["a.txt"]);
    expect(canarySweep([root], ["absent"], root)).toEqual([]);
    expect(canarySweep([], ["absent"], root)).toEqual([]);
  });

  it("does not follow a link out of the tree", () => {
    const root = dirOf();
    const outside = dirOf();
    writeFileSync(join(outside, "leak.txt"), "marker");
    symlinkSync(outside, join(root, "link"));
    symlinkSync(join(outside, "leak.txt"), join(root, "file-link"));
    expect(canarySweep([root], ["marker"], root)).toEqual([]);
  });

  it("answers for a text and for bytes", () => {
    expect(carriesCanary("xx marker yy", ["marker"])).toBe(true);
    expect(carriesCanaryBytes(Buffer.from("xx marker yy"), ["marker"])).toBe(true);
    expect(carriesCanaryBytes(new Uint8Array(Buffer.from("marker")), ["marker"])).toBe(true);
    expect(carriesCanary("nothing", ["marker"])).toBe(false);
    expect(carriesCanary("nothing", [])).toBe(false);
  });
});
