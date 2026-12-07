/**
 * #1466: a run of a suite of one node where the project's source context has no digest to give (a context that digests nothing) is
 * given none: no key at all, not an undefined one.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { FoundEvalSuite } from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";

class Target {
  readonly kind = "target";
}
class Suite {
  readonly kind = "suite";
}

vi.mock("../../src/eval/source-context.js", () => ({ contextOf: () => ({}) }));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  evalSuiteOf: () => ({ target: Target }),
}));

const { componentDigestOptionOf, nodeDigestOptionOf } =
  await import("../../src/eval/node-digest.js");

describe("a source context with no digest", () => {
  it("gives a run of a node none, whichever way it is asked", () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-no-digest-"));
    const app = join(root, "app.ts");
    writeFileSync(app, "");
    const context = asFixture<CommandContext>({
      values: { application: app },
      io: { cwd: root },
    });

    expect(nodeDigestOptionOf(context, asFixture<FoundEvalSuite>({ suite: Suite }))).toStrictEqual(
      {},
    );
    expect(componentDigestOptionOf(root, app, Target)).toStrictEqual({});
  });
});
