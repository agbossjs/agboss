/**
 * #1609 — a project `agboss create` wrote runs on its `.env` alone: the secrets it asks for there are
 * application variables, never `AGBOSS_*`, which `.env` may not set.
 */
import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { specFromFlags } from "../../src/scaffold/flags.js";
import { planGenerate } from "../../src/scaffold/generate.js";
import type { WorkflowSpec } from "../../src/scaffold/plan.js";
import { planProject } from "../../src/scaffold/project.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { agboss } from "../cli/agboss.js";
import { freshRoot, removeRoots } from "../day2-project.js";

const pets = new URL("../fixtures/openapi/pets.yaml", import.meta.url).pathname;

afterAll(() => {
  removeRoots();
});

describe("a project agboss create wrote", () => {
  it("opens its application on the variables of its .env alone, a generated client's too", async () => {
    const root = freshRoot("create-run");
    const spec = specFromFlags("desk", { yes: true }) as WorkflowSpec;
    await applyChanges(root, { create: planProject(spec), modify: [] });
    appendFileSync(join(root, ".env"), "OPENROUTER_API_KEY=test-key\n");

    const created = await agboss(["pauses", "list", "--json"], root);

    expect(created.code, created.stdout + created.stderr).toBe(0);

    copyFileSync(pets, join(root, "pets.yaml"));
    await applyChanges(
      root,
      await planGenerate(
        "openapi",
        "pets",
        { workflow: "desk-workflow", agent: spec.agents[0]?.name ?? "", url: "pets.yaml" },
        root,
      ),
    );
    // the generated storage asks for one secret more: the person adds it to `.env`
    const asked = /idempotencySecret: secret\("(\w+)"\)/u.exec(
      readFileSync(join(root, "src/storages/desk.database-storage.ts"), "utf8"),
    )?.[1];
    appendFileSync(join(root, ".env"), `${asked ?? ""}=test-only-idempotency-secret-0123456789\n`);

    const generated = await agboss(["pauses", "list", "--json"], root);

    expect(generated.code, generated.stdout + generated.stderr).toBe(0);
  }, 240_000);

  it("#1609: adds no secret variable to a storage that already reads one by another name", async () => {
    const root = freshRoot("create-secret");
    const spec = specFromFlags("desk", { yes: true }) as WorkflowSpec;
    await applyChanges(root, { create: planProject(spec), modify: [] });
    const storage = join(root, "src/storages/desk.database-storage.ts");
    writeFileSync(
      storage,
      readFileSync(storage, "utf8")
        .replace(
          "@DatabaseStorage({",
          '@DatabaseStorage({\n  idempotencySecret: secret("AGBOSS_IDEMPOTENCY_SECRET"),',
        )
        .replace(
          'from "@agboss/core";',
          'from "@agboss/core";\nimport { secret } from "@agboss/core";',
        ),
    );
    copyFileSync(pets, join(root, "pets.yaml"));

    const plan = await planGenerate(
      "openapi",
      "pets",
      { workflow: "desk-workflow", agent: spec.agents[0]?.name ?? "", url: "pets.yaml" },
      root,
    );

    const example = plan.modify.find((file) => file.path === ".env.example");
    expect(example?.content ?? "").not.toMatch(/^IDEMPOTENCY_SECRET=/mu);
  }, 120_000);

  it("#1609: still opens its application after generate workflow and generate router", async () => {
    const root = freshRoot("create-grow");
    const spec = specFromFlags("desk", { yes: true }) as WorkflowSpec;
    await applyChanges(root, { create: planProject(spec), modify: [] });
    appendFileSync(join(root, ".env"), "OPENROUTER_API_KEY=test-key\n");

    await applyChanges(root, await planGenerate("workflow", "refund-workflow", {}, root));
    await applyChanges(
      root,
      await planGenerate("router", "topic-router", { workflow: "desk-workflow" }, root),
    );

    for (const router of ["refund-main", "topic"])
      expect(
        readFileSync(join(root, `src/routers/${router}/${router}.router.ts`), "utf8"),
      ).toContain("modelProvider: DecisionsModelProvider,");
    const opened = await agboss(["pauses", "list", "--json"], root);
    expect(opened.code, opened.stdout + opened.stderr).toBe(0);
  }, 240_000);
});
