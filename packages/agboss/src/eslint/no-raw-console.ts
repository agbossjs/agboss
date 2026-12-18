// Lint rule `agboss/no-raw-console` (#1610): a component logs through `StepLogger` (`deps: [StepLogger]`),
// which stamps the entry with its step and masks it with the workflow's `@PiiPolicy` policies — a
// raw `console.log` / `warn` / `error` / `info` / `debug` writes the value as it is, off the trace.
// Flags every use of the global `console` in a project's `src/`, except inside a class that
// `extends Logger` (it is where the line is finally written) or carries `@AllowAmbientEffects({
// reason })`, and in every test file. A local `const console = …` is the project's own and is not flagged.
import { AST_NODE_TYPES, TSESLint, type TSESTree } from "@typescript-eslint/utils";

/** The message of the rule. */
export type RawConsoleMessageId = "raw";

const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:(?:^|[\\/])tests[\\/])/u;

/** The framework loggers: a class extending one writes the line itself. */
const LOGGER_BASES: ReadonlySet<string> = new Set([
  "Logger",
  "ConsoleLogger",
  "JsonLogger",
  "SilentLogger",
]);

type ClassNode = TSESTree.ClassDeclaration | TSESTree.ClassExpression;

/** Whether `identifier` names the global `console` (a local of the same name is not flagged). */
function isGlobalConsole(
  identifier: TSESTree.Identifier,
  scopeManager: TSESLint.Scope.ScopeManager | null,
): boolean {
  if (identifier.name !== "console" || scopeManager === null) return false;
  const reference = scopeManager.scopes
    .flatMap((scope) => scope.references)
    .find((one) => one.identifier === identifier);
  const variable = reference?.resolved ?? null;
  return (
    variable === null ||
    (variable.scope.type === TSESLint.Scope.ScopeType.global && variable.defs.length === 0)
  );
}

const decoratorNameOf = (decorator: TSESTree.Decorator): string | undefined => {
  const { expression } = decorator;
  const callee = expression.type === AST_NODE_TYPES.CallExpression ? expression.callee : expression;
  if (callee.type === AST_NODE_TYPES.Identifier) return callee.name;
  return callee.type === AST_NODE_TYPES.MemberExpression &&
    callee.property.type === AST_NODE_TYPES.Identifier
    ? callee.property.name
    : undefined;
};

/** Whether the class is a logger itself, or says on purpose that its ambient effects are its own. */
function isExempt(cls: ClassNode): boolean {
  const base = cls.superClass;
  if (base?.type === AST_NODE_TYPES.Identifier && LOGGER_BASES.has(base.name)) return true;
  return cls.decorators.some((decorator) => decoratorNameOf(decorator) === "AllowAmbientEffects");
}

/** Whether a node sits inside an exempt class. */
function inExemptClass(ancestors: readonly TSESTree.Node[]): boolean {
  return ancestors.some(
    (node) =>
      (node.type === AST_NODE_TYPES.ClassDeclaration ||
        node.type === AST_NODE_TYPES.ClassExpression) &&
      isExempt(node),
  );
}

export const noRawConsole: TSESLint.RuleModule<RawConsoleMessageId> = {
  meta: {
    defaultOptions: [],
    type: "suggestion",
    docs: { description: "No raw `console.*`: `StepLogger` instead" },
    messages: {
      raw: "`console.{{method}}` writes to the console as it is, past the `@PiiPolicy` masking and the trace of the step: inject `StepLogger` (`deps: [StepLogger]`), or mark the class `@AllowAmbientEffects({ reason })`.",
    },
    schema: [],
  },
  create(context) {
    if (TEST_FILE.test(context.filename)) return {};
    return {
      MemberExpression: (node) => {
        if (node.object.type !== AST_NODE_TYPES.Identifier) return;
        if (!isGlobalConsole(node.object, context.sourceCode.scopeManager)) return;
        if (inExemptClass(context.sourceCode.getAncestors(node))) return;
        const method =
          node.property.type === AST_NODE_TYPES.Identifier && !node.computed
            ? node.property.name
            : "…";
        context.report({ node, messageId: "raw", data: { method } });
      },
    };
  },
};
