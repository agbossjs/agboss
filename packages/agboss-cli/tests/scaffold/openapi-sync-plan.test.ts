/**
 * #1625 AC4 — the plan of `agboss generate openapi <name> --sync`, in process and without a compiler: what a changed
 * document adds, updates and removes, the `@Tool` options kept, what is kept of how the client was made, which agent is
 * wired, the refusals (a name that is no tool name, a path that leaves the project) and that a refused plan writes nothing.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyEdits } from "../../src/refactor/edits.js";
import { unwireEdits, withoutUnusedImport } from "../../src/refactor/unwire.js";
import { ScaffoldUsageError } from "../../src/scaffold/errors.js";
import { specFromFlags } from "../../src/scaffold/flags.js";
import { planGenerate, type GenerateOptions } from "../../src/scaffold/generate.js";
import type { WorkflowSpec } from "../../src/scaffold/plan.js";
import { planProject } from "../../src/scaffold/project.js";
import { applyChanges, type Changes } from "../../src/scaffold/write.js";
import { freshRoot, removeRoots } from "../day2-project.js";

const fixtures = new URL("../fixtures/openapi/", import.meta.url).pathname;
const pristine = readFileSync(join(fixtures, "pets.yaml"), "utf8");
const AGENT = "src/agents/keeper/keeper.agent.ts";

const OWNERS = `  /owners:
    get:
      operationId: listOwners
      summary: Every owner
      responses:
        "200":
          description: The owners
          content:
            application/json:
              schema:
                type: array
                items:
                  type: string
  /pets:
`;
const withoutCreate = (text: string): string =>
  text.replace(
    / {4}post:\n {6}operationId: createPet[\s\S]*?\$ref: "#\/components\/schemas\/Pet"\ncomponents:/,
    "components:",
  );

/** A project with the generated client `name` made from pets.yaml with `options`. */
async function projectWith(name: string, options: Partial<GenerateOptions> = {}): Promise<string> {
  const root = freshRoot("sync-plan");
  const spec = specFromFlags("zoo", {
    yes: true,
    agents: "keeper-agent:Looks after pets,vet-agent:Treats pets",
    mcp: "none",
    rag: "none",
  }) as WorkflowSpec;
  await applyChanges(root, { create: planProject(spec), modify: [] });
  copyFileSync(join(fixtures, "pets.yaml"), join(root, "pets.yaml"));
  await applyChanges(
    root,
    await planGenerate(
      "openapi",
      name,
      { workflow: "zoo-workflow", agent: "keeper-agent", url: "pets.yaml", ...options },
      root,
    ),
  );
  return root;
}

const read = (root: string, path: string): string => readFileSync(join(root, path), "utf8");
const contentOf = (plan: Changes, path: string): string | undefined =>
  [...plan.create, ...plan.modify].find((one) => one.path === path)?.content;
const paths = (files: Changes["create"]): string[] => files.map((one) => one.path);

/** The document with `change` applied, for the length of `body`. */
async function withDocument<T>(
  root: string,
  change: (text: string) => string,
  body: () => Promise<T>,
): Promise<T> {
  writeFileSync(join(root, "pets.yaml"), change(pristine));
  try {
    return await body();
  } finally {
    writeFileSync(join(root, "pets.yaml"), pristine);
  }
}

afterAll(() => {
  removeRoots();
});

describe("AC4: the plan of --sync", () => {
  let root: string;
  const sync = (name = "pets", options: GenerateOptions = {}): Promise<Changes> =>
    planGenerate("openapi", name, { sync: true, ...options }, root);
  beforeAll(async () => {
    root = await projectWith("pets");
  }, 120_000);

  it("AC4: a document that did not change adds, updates and removes nothing", async () => {
    const plan = await sync();

    expect(plan.report).toEqual({
      synced: "pets",
      addedOperations: [],
      updatedOperations: [],
      removedOperations: [],
    });
    expect(plan.delete).toEqual([]);
    expect(plan.create).toEqual([]);
  });

  it("#1609: the --idempotency-header the client was made with is kept: the keyed write stays keyed", async () => {
    const keyed = await projectWith("pets", { idempotencyHeader: "X-Request-Key" });
    writeFileSync(
      join(keyed, "pets.yaml"),
      pristine.replace(
        "      summary: Add a pet\n",
        "      summary: Add a pet\n      parameters:\n        - name: X-Request-Key\n          in: header\n          schema:\n            type: string\n",
      ),
    );
    const sync = (): Promise<Changes> => planGenerate("openapi", "pets", { sync: true }, keyed);
    await applyChanges(
      keyed,
      await planGenerate(
        "openapi",
        "pets",
        { sync: true, idempotencyHeader: "X-Request-Key" },
        keyed,
      ),
    );

    const plan = await sync();

    expect(plan.report).toMatchObject({ updatedOperations: [] });
    expect(read(keyed, "src/services/pets-api.service.ts")).toContain(
      '"idempotencyHeader":"X-Request-Key"',
    );
    expect(read(keyed, "src/tools/create-pet.tool.ts")).toContain("sendOnce");
  }, 120_000);

  it("AC4: an added operation gets its tool, DTOs and test and is wired in; only the files that exist are modified", async () => {
    const plan = await withDocument(
      root,
      (text) => text.replace("  /pets:\n", OWNERS),
      () => sync(),
    );

    expect(plan.report).toMatchObject({
      addedOperations: ["list-owners-tool"],
      updatedOperations: [],
      removedOperations: [],
    });
    expect(paths(plan.create)).toEqual(
      expect.arrayContaining([
        "src/tools/list-owners.tool.ts",
        "tests/tools/list-owners.tool.test.ts",
      ]),
    );
    expect(paths(plan.modify)).toContain(AGENT);
    expect(paths(plan.modify)).not.toContain("src/tools/list-owners.tool.ts");
    expect(paths(plan.modify)).not.toContain("src/tools/get-pet.tool.ts");
    expect(contentOf(plan, AGENT)).toContain("ListOwnersTool");
    expect(plan.delete).toEqual([]);
  });

  it("AC4: a tool a person took out of the agent is not wired back; the changed operation alone is written again, its @Tool options kept", async () => {
    const path = join(root, "src/tools/delete-pet.tool.ts");
    const original = readFileSync(path, "utf8");
    const agentText = read(root, AGENT);
    writeFileSync(
      path,
      `import { kilobytes } from "@agboss/core/units";\n${original.replace(
        "  timeout: seconds(30),",
        "  timeout: seconds(30),\n  maxResultSize: kilobytes(4),",
      )}`,
    );
    writeFileSync(
      join(root, AGENT),
      withoutUnusedImport(
        AGENT,
        applyEdits(agentText, unwireEdits(AGENT, agentText, "GetPetTool")),
        "GetPetTool",
      ),
    );
    try {
      const plan = await withDocument(
        root,
        (text) => text.replace("summary: Remove a pet\n", "summary: Remove a pet for good\n"),
        () => sync(),
      );

      expect(plan.report).toMatchObject({
        addedOperations: [],
        updatedOperations: ["delete-pet-tool"],
        removedOperations: [],
      });
      const tool = contentOf(plan, "src/tools/delete-pet.tool.ts") ?? "";
      expect(tool).toContain("Remove a pet for good");
      expect(tool).toContain("maxResultSize: kilobytes(4),");
      expect(tool).toMatch(/import \{[^}]*kilobytes[^}]*\} from "@agboss\/core\/units"/u);
      expect(paths(plan.create)).toEqual([]);
      expect(paths(plan.modify)).toContain("src/tools/delete-pet.tool.ts");
      expect(paths(plan.modify)).not.toContain("src/tools/get-pet.tool.ts");
      expect(contentOf(plan, AGENT) ?? "").not.toContain("GetPetTool");
    } finally {
      writeFileSync(path, original);
      writeFileSync(join(root, AGENT), agentText);
    }
  });

  it("AC4: a dropped operation is unwired from every agent that wires it and nowhere else; its tool, test and DTO files go, the others stay", async () => {
    const vet = "src/agents/vet/vet.agent.ts";
    const extra = "src/extra/extra.ts";
    const vetText = read(root, vet);
    writeFileSync(
      join(root, vet),
      `import { CreatePetTool } from "../../tools/create-pet.tool.js";\n${vetText}`,
    );
    mkdirSync(join(root, "src/extra"), { recursive: true });
    writeFileSync(
      join(root, extra),
      'import { CreatePetTool } from "../tools/create-pet.tool.js";\n@Application({ providers: [CreatePetTool] })\nexport class Extra {}\n',
    );
    try {
      const plan = await withDocument(root, withoutCreate, () => sync());

      expect(plan.report).toMatchObject({
        removedOperations: ["create-pet-tool"],
        addedOperations: [],
        updatedOperations: [],
      });
      expect(plan.delete).toEqual(
        expect.arrayContaining([
          "src/tools/create-pet.tool.ts",
          "tests/tools/create-pet.tool.test.ts",
          "src/dto/create-pet-input.dto.ts",
          "src/dto/create-pet-body.dto.ts",
        ]),
      );
      expect(plan.delete?.some((path) => path.includes("get-pet"))).toBe(false);
      expect(contentOf(plan, AGENT) ?? "").not.toContain("CreatePetTool");
      expect(contentOf(plan, AGENT) ?? "").toContain("GetPetTool");
      expect(paths(plan.modify)).not.toContain(extra);
      expect(paths(plan.modify)).not.toContain(vet);
    } finally {
      writeFileSync(join(root, vet), vetText);
      unlinkSync(join(root, extra));
    }
  });

  it("AC4: the agent that wires the most of the client's tools is the one new tools go to; the first by path on a tie", async () => {
    const lone = "src/agents/aaa/aaa.agent.ts";
    const tie = "src/agents/bbb/bbb.agent.ts";
    const keeper = read(root, AGENT);
    const wired = /tools: \[[^\]]*\]/u.exec(keeper)?.[0] ?? "";
    mkdirSync(join(root, "src/agents/aaa"), { recursive: true });
    mkdirSync(join(root, "src/agents/bbb"), { recursive: true });
    writeFileSync(
      join(root, lone),
      '@Agent({ name: "aaa-agent", description: "x", tools: [GetPetTool] })\nexport class AaaAgent {}\nimport { GetPetTool } from "../../tools/get-pet.tool.js";\n',
    );
    try {
      const plan = await withDocument(
        root,
        (text) => text.replace("  /pets:\n", OWNERS),
        () => sync(),
      );

      expect(wired).not.toBe("");
      expect(paths(plan.modify)).toContain(AGENT);
      expect(paths(plan.modify)).not.toContain(lone);
      writeFileSync(join(root, AGENT), read(root, lone).replace("aaa", "keeper"));
      writeFileSync(join(root, tie), read(root, lone));
      const tied = await withDocument(
        root,
        (text) => text.replace("  /pets:\n", OWNERS),
        () => sync(),
      );
      expect(paths(tied.modify)).toContain(lone);
      expect(paths(tied.modify)).not.toContain(tie);
    } finally {
      writeFileSync(join(root, AGENT), keeper);
      unlinkSync(join(root, lone));
      unlinkSync(join(root, tie));
    }
  });
});

describe("AC4: which file holds the tools", () => {
  it("AC4: only a file of an agent is the holder, whatever else imports the tools", async () => {
    const root = await projectWith("pets");
    const keeper = read(root, AGENT);
    writeFileSync(join(root, "src/aaa-barrel.ts"), `${keeper}\n${keeper}`);
    writeFileSync(
      join(root, AGENT),
      keeper
        .replace(/import \{ DeletePetTool \}[^\n]*\n/u, "")
        .replace(/\bDeletePetTool,?\s*/gu, ""),
    );
    try {
      const plan = await withDocument(
        root,
        (text) => text.replace("  /pets:\n", OWNERS),
        () => planGenerate("openapi", "pets", { sync: true }, root),
      );

      expect(paths(plan.modify)).toContain(AGENT);
      expect(paths(plan.modify)).not.toContain("src/aaa-barrel.ts");
    } finally {
      writeFileSync(join(root, AGENT), keeper);
    }
  }, 120_000);
});

describe("AC4: what a sync keeps of how the client was made", () => {
  it("AC4: the operations, the timeout and the auth of the first generation stay unless the call says another", async () => {
    const root = await projectWith("kept", { operations: "getPet", timeout: "5000", auth: "none" });
    const plan = await planGenerate("openapi", "kept", { sync: true }, root);
    const again = await planGenerate(
      "openapi",
      "kept",
      { sync: true, timeout: "7000", auth: "bearer", operations: "getPet,listPets" },
      root,
    );

    expect(plan.report).toMatchObject({
      addedOperations: [],
      updatedOperations: [],
      removedOperations: [],
    });
    const service = contentOf(plan, "src/services/kept-api.service.ts") ?? "";
    expect(service).toContain("AbortSignal.timeout(5000)");
    expect(service).not.toContain("authorization");
    expect(service).toContain('"only":"getPet"');
    expect(again.report).toMatchObject({ addedOperations: ["list-pets-tool"] });
    const next = contentOf(again, "src/services/kept-api.service.ts") ?? "";
    expect(next).toContain("AbortSignal.timeout(7000)");
    expect(next).toContain("Bearer");
  }, 120_000);

  it("AC4: an operation whose name has the word tool in it is unwired by its own class when it is dropped", async () => {
    const root = freshRoot("sync-tool-word");
    const spec = specFromFlags("zoo", {
      yes: true,
      agents: "keeper-agent:Looks after pets",
      mcp: "none",
      rag: "none",
    }) as WorkflowSpec;
    await applyChanges(root, { create: planProject(spec), modify: [] });
    const doc = (extra: string): string =>
      `openapi: 3.0.3\ninfo: { title: T, version: "1" }\nservers: [{ url: "https://t.example.com" }]\npaths:\n  /k:\n    get:\n      operationId: keep\n      summary: k\n      responses: { "200": { description: ok } }\n${extra}`;
    const aToolB =
      '  /a:\n    get:\n      operationId: aToolB\n      summary: a\n      responses: { "200": { description: ok } }\n';
    writeFileSync(join(root, "t.yaml"), doc(aToolB));
    await applyChanges(
      root,
      await planGenerate(
        "openapi",
        "tw",
        { workflow: "zoo-workflow", agent: "keeper-agent", url: "t.yaml" },
        root,
      ),
    );
    writeFileSync(join(root, "t.yaml"), doc(""));

    const plan = await planGenerate("openapi", "tw", { sync: true }, root);

    expect(plan.report).toMatchObject({ removedOperations: ["a-tool-b-tool"] });
    expect(plan.delete).toContain("src/tools/a-tool-b.tool.ts");
    expect(contentOf(plan, AGENT) ?? "").not.toContain("AToolBTool");
    expect(contentOf(plan, AGENT) ?? "").toContain("KeepTool");
  }, 120_000);
});

describe("AC4: what --sync refuses", () => {
  let root: string;
  beforeAll(async () => {
    root = await projectWith("pets");
  }, 120_000);
  const sync = (): Promise<Changes> => planGenerate("openapi", "pets", { sync: true }, root);

  it("AC4: a name with no generated client is refused, saying so", async () => {
    await expect(planGenerate("openapi", "nothing", { sync: true }, root)).rejects.toThrowError(
      /generate it first/,
    );
  });

  it("AC4: a client whose tools no agent wires says which folder was looked in", async () => {
    const path = join(root, AGENT);
    const original = readFileSync(path, "utf8");
    writeFileSync(path, original.replaceAll("/tools/", "/gone/"));
    try {
      await expect(sync()).rejects.toThrowError(
        "No agent under src wires the tools generated for pets",
      );
    } finally {
      writeFileSync(path, original);
    }
  });

  it("AC4: a provenance name that is no tool name is a typed error and no plan", async () => {
    const path = join(root, "src/services/pets-api.service.ts");
    const original = readFileSync(path, "utf8");
    writeFileSync(path, original.replace('"name":"get-pet-tool"', '"name":"../../victim-tool"'));
    try {
      await expect(sync()).rejects.toThrowError(ScaffoldUsageError);
      await expect(sync()).rejects.toThrowError(/no tool name/);
    } finally {
      writeFileSync(path, original);
    }
  });

  it("AC4: a deletion that resolves outside the project refuses the whole plan and nothing is written", async () => {
    const outside = freshRoot("sync-outside");
    const victim = join(outside, "victim.ts");
    writeFileSync(victim, "V");
    const link = join(root, "src/dto/create-pet-input.dto.ts");
    const kept = readFileSync(link, "utf8");
    unlinkSync(link);
    symlinkSync(victim, link);
    try {
      const plan = await withDocument(root, withoutCreate, () => sync());
      const agentBefore = read(root, AGENT);

      await expect(applyChanges(root, plan)).rejects.toThrowError(
        expect.objectContaining({ code: "refactor.path-outside" }),
      );

      expect(readFileSync(victim, "utf8")).toBe("V");
      expect(read(root, AGENT)).toBe(agentBefore);
      expect(existsSync(join(root, "src/tools/create-pet.tool.ts"))).toBe(true);
    } finally {
      unlinkSync(link);
      mkdirSync(dirname(link), { recursive: true });
      writeFileSync(link, kept);
    }
  });
});
