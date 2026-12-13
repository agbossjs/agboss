// The import-isolation rules of the framework's sources (routers, tools, turns, the model-call seam,
// the LangChain adapter), split from eslint.config.js.

/**
 * #1553: `@langchain/*` is imported only by `packages/agboss/src/langchain-adapter/`, in the core's
 * sources and its tests. Turned on by `node scripts/rewrite-langchain-imports.mjs --write`, which
 * rewrites the imports first: the rule and the rewritten imports land together.
 */
export const LANGCHAIN_GATE = false;

/** The pattern of the adapter rule: on while the gate is. */
export const langchainImportPatterns = [
  {
    regex: "^@langchain/",
    message: "Import @langchain/* only through src/langchain-adapter/ (#1553).",
  },
];
const langchainGate = LANGCHAIN_GATE ? langchainImportPatterns : [];

/** What any framework module may not import (src/routers, tools and turns have their own rules). */
const frameworkImportPatterns = [
  {
    regex: "(^|/)examples/",
    message: "The framework never imports example code (#91).",
  },
  {
    regex: "/routers/(?!index\\.js$)",
    message: "Import routers only through src/routers/index.ts.",
  },
  {
    regex: "/tools/(?!index\\.js$)",
    message: "Import tools only through src/tools/index.ts.",
  },
  {
    regex: "/turns/(?!index\\.js$)",
    message: "Import turns only through src/turns/index.ts.",
  },
];

/** Every model call goes through ModelGateway (#135): only src/llm and src/routers touch clients. */
const modelClientImportPatterns = [
  {
    regex: "^@langchain/openai",
    message: "Model clients are created only behind ModelGateway (src/llm/gateway.ts).",
  },
  {
    // #1553: the adapter's lazy OpenAI client (#956, #646)
    regex: "/langchain-adapter/openai\\.js$",
    message: "Model clients are created only behind ModelGateway (src/llm/gateway.ts).",
  },
  {
    regex: "/llm/(model|jev-client)\\.js$",
    message: "Model clients are created only behind ModelGateway (src/llm/gateway.ts).",
  },
];

/** The flat-config blocks that keep the framework's layers apart. */
export const isolationRules = [
  {
    files: ["packages/agboss/src/routers/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "(^|/)examples/",
              message: "The framework never imports example code (#91).",
            },
            {
              regex: "/(graph|prompts|tools)/",
              message: "Routers are isolated: depend only on config, finops and llm.",
            },
            ...langchainGate,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/agboss/src/tools/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "(^|/)examples/",
              message: "The framework never imports example code (#91).",
            },
            {
              regex: "/(graph|prompts|routers)/",
              message: "Tools are isolated: depend only on config, finops and llm.",
            },
            ...langchainGate,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/agboss/src/turns/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "(^|/)examples/",
              message: "The framework never imports example code (#91).",
            },
            {
              // `../core/` and `../units/` only: core is the leaf layer of errors and has no dependencies
              // (#1194, so the turn store's stored texts are read with `parsedStoredJson`), units hold
              // `Usd` (#1318, a Turn's cost); turns stay isolated from infrastructure, stores and
              // everything else.
              regex: "^\\.\\./(?!(core|units)/)",
              message: "Turns are isolated: they depend on nothing else in src but core and units.",
            },
            ...langchainGate,
          ],
        },
      ],
    },
  },
  {
    // `Metadata` is a class of static methods by spec: one name that is both the call site and the type
    files: ["packages/agboss/src/flow/metadata.ts"],
    rules: { "@typescript-eslint/no-extraneous-class": ["error", { allowStaticOnly: true }] },
  },
  {
    files: ["packages/agboss/src/**/*.ts"],
    ignores: [
      "packages/agboss/src/llm/**",
      "packages/agboss/src/models/**",
      "packages/agboss/src/routers/**",
      "packages/agboss/src/tools/**",
      "packages/agboss/src/turns/**",
      "packages/agboss/src/langchain-adapter/**",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [...frameworkImportPatterns, ...modelClientImportPatterns, ...langchainGate] },
      ],
    },
  },
  {
    // the adapter itself (#1553): the one importer of @langchain/*
    files: ["packages/agboss/src/langchain-adapter/**/*.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: frameworkImportPatterns }] },
  },
  {
    // the model-call seam itself (#135): src/llm and the model providers (#151) create the clients
    files: ["packages/agboss/src/llm/**/*.ts", "packages/agboss/src/models/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [...frameworkImportPatterns, ...langchainGate] },
      ],
    },
  },
  {
    // the core's tests import LangChain through the adapter too: its barrel, `testing.js`, a part a mock replaces
    files: ["packages/agboss/tests/**/*.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: langchainGate }] },
  },
];

/** #1553: the CLI's one LangChain package, `@langchain/langgraph-api`, only in its Studio server. */
export const cliLangchainPatterns = [
  {
    regex: "^@langchain/",
    message: "Only src/cli/studio*.ts imports @langchain/langgraph-api in the CLI (#1553).",
  },
];
