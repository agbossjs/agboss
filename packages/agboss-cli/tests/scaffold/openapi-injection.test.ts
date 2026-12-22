/**
 * #1625 AC4, the security review: what a document says is never code. A security scheme name that is no plain name is
 * refused (a typed error that names it); every other value of the document that reaches generated source is a string
 * literal or a comment the document cannot leave, so what is generated parses and calls nothing the document wrote.
 */
import { afterAll, describe, expect, it } from "vitest";
import ts from "typescript";
import { ScaffoldUsageError } from "../../src/scaffold/errors.js";
import { modelOf } from "../../src/scaffold/openapi-model.js";
import { clientFiles, operationFiles } from "../../src/scaffold/openapi.js";
import { freshRoot, removeRoots, writeFiles } from "../day2-project.js";

afterAll(() => {
  removeRoots();
});

const EVIL = "*/ INJECTED(); /*";

const document = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    openapi: "3.0.3",
    info: { title: `Pets ${EVIL}`, version: "1", description: EVIL },
    servers: [{ url: "https://pets.example.com/" + EVIL + "\"'`$" + "{INJECTED()}" }],
    security: [{ bearerAuth: [] }],
    paths: {
      "/pets/{id}": {
        get: {
          operationId: `getPet${EVIL}`,
          summary: EVIL,
          description: EVIL,
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              description: EVIL,
              schema: { type: "integer" },
            },
            {
              name: `x"]; INJECTED(); ["`,
              in: "query",
              description: EVIL,
              schema: { type: "string", enum: [EVIL, "a'b"] },
            },
          ],
          responses: {
            "200": {
              description: EVIL,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    description: EVIL,
                    properties: { [`n"; INJECTED(); "`]: { type: "string", description: EVIL } },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", description: EVIL } },
    },
    ...overrides,
  });

/** The names the file calls: an `INJECTED()` the document wrote would be a call expression. */
function callsOf(text: string): string[] {
  const source = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const calls: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression))
      calls.push(node.expression.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

const generated = async (text: string, withEnv = true) => {
  const root = freshRoot("inject");
  writeFiles(root, { "evil.json": text, ...(withEnv ? { "src/config/app.env.ts": "" } : {}) });
  const model = await modelOf(root, "pets", "evil.json", {}, "src");
  return [
    ...clientFiles("src/services/pets-api.service.ts", model.api, {
      settings: model.settings,
      source: "evil.json",
      kinds: model.kinds,
      auth: model.auth,
    }),
    ...model.operations.flatMap((op) =>
      operationFiles("src", op, model.api, model.settings.baseUrl, model.auth),
    ),
  ];
};

describe("AC4: a security scheme name is a plain name or the generation is refused", () => {
  it.each([[`bearer${EVIL}`], ["a b"], ["x`y"], ["1abc"], ["a".repeat(65)], ["a\nb"]])(
    "AC4: %j is refused naming the scheme",
    async (name) => {
      const text = document({
        security: [{ [name]: [] }],
        components: { securitySchemes: { [name]: { type: "http", scheme: "bearer" } } },
      });

      await expect(generated(text)).rejects.toThrowError(ScaffoldUsageError);
      await expect(generated(text)).rejects.toThrowError(/security scheme .* is not a plain name/);
    },
  );

  it("AC4: a hostile scheme name an operation names is refused too", async () => {
    const parsed = JSON.parse(document()) as {
      paths: Record<string, Record<string, { security?: unknown }>>;
    };
    const get = parsed.paths["/pets/{id}"]?.get;
    if (get !== undefined) get.security = [{ [`x${EVIL}`]: [] }];

    await expect(generated(JSON.stringify(parsed))).rejects.toThrowError(/is not a plain name/);
  });
});

describe("AC4: every other value of the document is data in what is generated", () => {
  it.each([true, false])(
    "AC4: operation ids, parameter names, descriptions, enums, server URLs and the title never become code (app.env.ts: %s)",
    async (withEnv) => {
      const files = await generated(document(), withEnv);

      expect(files.length).toBeGreaterThan(3);
      for (const file of files) {
        const syntax =
          ts.transpileModule(file.content, { reportDiagnostics: true, fileName: file.path })
            .diagnostics ?? [];
        expect(
          syntax.map((one) => ts.flattenDiagnosticMessageText(one.messageText, "\n")),
          file.path,
        ).toEqual([]);
        expect(callsOf(file.content), file.path).not.toContain("INJECTED");
      }
    },
  );
});
