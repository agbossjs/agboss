/**
 * #863: `SqliteFtsRagSource.fingerprint()` — the identity of what the index serves, so an eval replay
 * cache never replays a step over other passages: it follows the indexed documents and the chunk
 * length, and is the same for the same index, whatever the machine or the folder.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { RagSource } from "../../src/rag/rag-source.js";
import { SqliteFtsRagSource } from "../../src/rag/sqlite-fts.js";
import { index } from "./access.js";

const scope = { tenantId: "default", scopeId: "default", signal: new AbortController().signal };

async function source(
  files: Readonly<Record<string, string>>,
  maxChunkLength?: number,
): Promise<{ folder: string; rag: SqliteFtsRagSource }> {
  const folder = await mkdtemp(join(tmpdir(), "fts-fp-"));
  for (const [name, text] of Object.entries(files)) await writeFile(join(folder, name), text);
  const rag = new SqliteFtsRagSource({
    directory: folder,
    path: join(folder, "index", "fts.sqlite"),
    ...(maxChunkLength === undefined ? {} : { maxChunkLength }),
  });
  return { folder, rag };
}

describe("#863: SqliteFtsRagSource.fingerprint", () => {
  it("is an optional method of every RagSource, and SqliteFtsRagSource has it", async () => {
    const { rag } = await source({ "a.md": "alpha" });

    expectTypeOf<RagSource["fingerprint"]>().toEqualTypeOf<(() => Promise<string>) | undefined>();
    expect(typeof rag.fingerprint).toBe("function");
  });

  it("is the same for the same documents in another folder and changes with a document's text", async () => {
    const one = await source({ "a.md": "alpha", "b.md": "beta" });
    const two = await source({ "a.md": "alpha", "b.md": "beta" });
    const changed = await source({ "a.md": "alpha", "b.md": "beta!" });
    for (const each of [one, two, changed]) await index(each.rag, scope);

    const first = await one.rag.fingerprint();

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await two.rag.fingerprint()).toBe(first);
    expect(await changed.rag.fingerprint()).not.toBe(first);
  });

  it("changes when a document is added or gone, and with the chunk length", async () => {
    const base = await source({ "a.md": "alpha" });
    const more = await source({ "a.md": "alpha", "b.md": "beta" });
    const shorter = await source({ "a.md": "alpha" }, 100);
    for (const each of [base, more, shorter]) await index(each.rag, scope);

    const first = await base.rag.fingerprint();

    expect(await more.rag.fingerprint()).not.toBe(first);
    expect(await shorter.rag.fingerprint()).not.toBe(first);
  });

  it("follows the index, not the folder: a document that is not indexed yet changes nothing", async () => {
    const { folder, rag } = await source({ "a.md": "alpha" });
    await index(rag, scope);
    const before = await rag.fingerprint();

    await writeFile(join(folder, "late.md"), "added after the index was built");

    expect(await rag.fingerprint()).toBe(before);
    await index(rag, scope);
    expect(await rag.fingerprint()).not.toBe(before);
  });

  it("an index not built yet has a digest of its own, not one of an index with documents", async () => {
    const empty = await source({});
    const built = await source({ "a.md": "alpha" });
    await index(built.rag, scope);

    expect(await empty.rag.fingerprint()).not.toBe(await built.rag.fingerprint());
  });
});
