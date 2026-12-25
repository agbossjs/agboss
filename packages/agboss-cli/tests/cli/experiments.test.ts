/** #1665 (r3 answer 11): `agboss experiments …` on the application's own stores: created from a file, moved, gated by exit code, ended. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-experiments-"));
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "experiments-test-idempotency-secret-0123",
};

const run = (...args: string[]) =>
  agboss(["experiments", ...args, "--application", APPLICATION, "--json"], CWD, ENV);

interface Shown {
  readonly experiment: {
    readonly experimentId: string;
    readonly status: string;
    readonly variants: readonly {
      readonly variantId: string;
      readonly weightBps: number;
      readonly status: string;
    }[];
  };
}

const shown = async (...args: string[]): Promise<Shown["experiment"]> =>
  (envelope(await run(...args)).result as Shown).experiment;

/** The canary written to a file as an operator would. */
function fileOf(name: string, more: object = {}): string {
  const canary = {
    name: "next build",
    workflow: "sqlite-checkout-workflow",
    tenantScope: "*",
    mode: "build-split",
    control: { buildId: "build-1" },
    variants: [{ variantId: "v1", buildId: "build-2", weightBps: 500, stepsBps: [1000, 2500] }],
    ...more,
  };
  writeFileSync(join(CWD, name), JSON.stringify(canary));
  return name;
}

describe("#1665: agboss experiments", () => {
  it("creates from a file, moves the shares, gates by the exit code, promotes and closes", async () => {
    const created = envelope(await run("create", "--file", fileOf("canary.json"), "--yes"));
    expect(created.ok).toBe(true);
    expect((created.result as { warnings: string[] }).warnings[0]).toContain("app.enqueue");
    const id = (created.result as Shown).experiment.experimentId;
    const of = ["--id", id, "--variant", "v1"];

    const held = await run("gate", ...of);
    expect(held.code).toBe(8);
    expect(envelope(held)).toMatchObject({
      ok: false,
      result: { verdict: "hold" },
      error: { code: "experiment.undecided" },
    });

    const second = ["--id", id, "--variant", "v2"];
    const added = await shown(
      "add-variant",
      ...second,
      "--build",
      "build-3",
      "--weight-bps",
      "100",
      "--yes",
    );
    expect(added.variants.map((one) => one.variantId)).toEqual(["v1", "v2"]);
    const stepped = await shown("step", ...of, "--yes");
    expect(stepped.variants[0]?.weightBps).toBe(1000);
    const weighed = await shown("reweight", ...of, "--weight-bps", "1200", "--yes");
    expect(weighed.variants[0]?.weightBps).toBe(1200);
    await shown("abort", ...second, "--yes");
    expect((await run("gate", ...second)).code).toBe(5);

    expect((await shown("promote", ...of, "--yes")).status).toBe("promoted");
    expect((await run("gate", ...of)).code).toBe(0);
    expect((await shown("close", "--id", id, "--yes")).status).toBe("completed");
    const listed = envelope(await run("list", "--status", "completed")).result as {
      readonly items: readonly { readonly experimentId: string }[];
    };
    expect(listed.items.map((one) => one.experimentId)).toEqual([id]);
  });

  it("a change without --yes, a bad number and a missing option are usage errors, and nothing is written", async () => {
    const file = fileOf("unconfirmed.json");
    const calls: readonly (readonly [readonly string[], string])[] = [
      [["create", "--file", file], "usage.confirmation-required"],
      [["create", "--yes"], "usage.missing-option"],
      [["create", "--file", "none.json", "--yes"], "usage.option-value"],
      [
        ["reweight", "--id", "x", "--variant", "v1", "--weight-bps", "15", "--yes"],
        "usage.option-value",
      ],
      [["list", "--limit", "0"], "usage.option-value"],
      [["gate", "--id", "x"], "usage.missing-option"],
    ];
    for (const [args, code] of calls) {
      const output = await run(...args);
      expect([output.code, envelope(output)]).toMatchObject([2, { ok: false, error: { code } }]);
    }
    const active = envelope(await run("list", "--status", "active")).result;
    expect(active).toEqual({ items: [] });
  });

  it("a misspelt guardrail and an unknown experiment end with 4 and the experiment's own code", async () => {
    const file = fileOf("typo.json", { guardrails: { maxErorRateDelta: 0.01 } });
    const refused = await run("create", "--file", file, "--yes");
    expect(refused.code).toBe(4);
    expect(envelope(refused)).toMatchObject({ error: { code: "experiment.invalid" } });

    const guarded = fileOf("guarded.json", { guardrails: { maxErrorRateDelta: 0.1 } });
    const unheld = await run("create", "--file", guarded, "--yes");
    expect([unheld.code, envelope(unheld)]).toMatchObject([
      4,
      { error: { code: "experiment.not-monitored" } },
    ]);

    const missing = await run("status", "--id", "none");
    expect([missing.code, envelope(missing)]).toMatchObject([
      4,
      { error: { code: "experiment.not-found" } },
    ]);
  });
});
