/**
 * #862, #1466 — the configHash of a node's report is the digest of the node's source with its closure,
 * computed by the CLI's analyzer (the core cannot read sources) and passed in.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Class } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { componentDigestOptionOf } from "../../src/eval/node-digest.js";
import { writeProjectTsconfig } from "./project-tsconfig.js";

/** Read as text by the source analyzer: never loaded, so it needs no more than the decorator. */
const SOURCE = `import { Agent } from "@agboss/core";

@Agent({ name: "digest-agent" })
export class DigestAgent {}
`;

const APP = "src/app.ts";

function project(source: string): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-digest-"));
  writeFileSync(join(root, "package.json"), '{ "name": "digest-project", "private": true }');
  writeProjectTsconfig(root);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "app.ts"), source);
  return root;
}

class DigestAgent {
  readonly kind = "agent";
}
class Unknown {
  readonly kind = "unknown";
}

const digestOf = (root: string, target: Class | undefined): string | undefined =>
  componentDigestOptionOf(root, join(root, APP), target).componentDigest;

describe("componentDigestOptionOf", () => {
  const source = SOURCE;

  it("is the sha-256 digest of the target's source, the same for the same tokens and another for a changed one", () => {
    const first = digestOf(project(source), DigestAgent);
    const reformatted = digestOf(
      project(`// a note\n${source.replace("{ name", "{\n  name")}`),
      DigestAgent,
    );
    const changed = digestOf(project(source.replace("digest-agent", "other-agent")), DigestAgent);

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(reformatted).toBe(first);
    expect(changed).not.toBe(first);
  });

  it("is none for a class the project does not hold, and for no target: the run keeps the kind-and-name hash", () => {
    const root = project(source);

    expect(componentDigestOptionOf(root, join(root, APP), Unknown)).toEqual({});
    expect(componentDigestOptionOf(root, join(root, APP), undefined)).toEqual({});
  });
});
