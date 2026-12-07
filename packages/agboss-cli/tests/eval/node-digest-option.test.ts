/**
 * #862, #1466: the digest a run of a suite of one node is given — of the target's source, from the project the command works on,
 * read once for all the suites of a run (`--all`), and none where the suite has no target or the project has no such class.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FoundEvalSuite } from "@agboss/core/internal";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";

const mocks = vi.hoisted(() => ({ evalSuiteOf: vi.fn() }));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  evalSuiteOf: mocks.evalSuiteOf,
}));

const { componentDigestOptionOf, nodeDigestOptionOf } =
  await import("../../src/eval/node-digest.js");

const SOURCE = `import { Agent } from "@agboss/core";

@Agent({ name: "digest-agent" })
export class DigestAgent {
  readonly kind = "agent";
}
class Nobody {
  readonly kind = "nobody";
}
`;

function project(source = SOURCE): { root: string; context: CommandContext } {
  const root = mkdtempSync(join(tmpdir(), "agboss-node-digest-"));
  writeFileSync(join(root, "package.json"), '{ "name": "digest-project", "private": true }');
  // the options the sources are read with (#1467): a digest stands on the project's tsconfig.json
  writeFileSync(join(root, "tsconfig.json"), "{}");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "app.ts"), source);
  const context = asFixture<CommandContext>({
    values: { application: join(root, "src", "app.ts") },
    io: { cwd: root },
  });
  return { root, context };
}

class DigestAgent {
  readonly kind = "agent";
}
class Nobody {
  readonly kind = "nobody";
}
const found = asFixture<FoundEvalSuite>({ suite: DigestAgent });

beforeEach(() => mocks.evalSuiteOf.mockReset().mockReturnValue({ target: DigestAgent }));

describe("nodeDigestOptionOf", () => {
  it("is the digest of the suite's target, from the project the command works on", () => {
    const { context } = project();

    expect(nodeDigestOptionOf(context, found).componentDigest).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("is none, with no key at all, for a suite with no target, and for a class the project does not hold", () => {
    const { context, root } = project();
    mocks.evalSuiteOf.mockReturnValue({ target: undefined });
    expect(nodeDigestOptionOf(context, found)).toStrictEqual({});
    mocks.evalSuiteOf.mockReturnValue(undefined);
    expect(nodeDigestOptionOf(context, found)).toStrictEqual({});
    mocks.evalSuiteOf.mockReturnValue({ target: Nobody });
    expect(nodeDigestOptionOf(context, found)).toStrictEqual({});
    expect(componentDigestOptionOf(root, join(root, "src", "app.ts"), Nobody)).toStrictEqual({});
    expect(componentDigestOptionOf(root, join(root, "src", "app.ts"), undefined)).toStrictEqual({});
  });

  it("is the same digest whichever way it is asked for", () => {
    const { context, root } = project();

    expect(componentDigestOptionOf(root, join(root, "src", "app.ts"), DigestAgent)).toStrictEqual(
      nodeDigestOptionOf(context, found),
    );
  });

  it("reads a project once: a run of many suites sees the sources as they were at the first", () => {
    const { root, context } = project();
    const first = nodeDigestOptionOf(context, found).componentDigest;
    writeFileSync(join(root, "src", "app.ts"), SOURCE.replace("digest-agent", "changed-agent"));

    expect(nodeDigestOptionOf(context, found).componentDigest).toBe(first);
  });

  it("keeps each project's own digests: another project, another file, another digest", () => {
    const one = project();
    const other = project(SOURCE.replace("digest-agent", "changed-agent"));
    const first = nodeDigestOptionOf(one.context, found).componentDigest;

    expect(nodeDigestOptionOf(other.context, found).componentDigest).not.toBe(first);
    expect(nodeDigestOptionOf(one.context, found).componentDigest).toBe(first);
  });
});
