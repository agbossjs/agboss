/**
 * `repo/no-unguarded-cause-walk` (#1930): flags loops or direct recursions that walk `.cause` or
 * `.errors` outside `packages/agboss/src/core/error-causes.ts`.
 *
 * Uses ESLint's syntax tree so comments, strings, regexes, destructuring, optional chaining,
 * bracket access, Reflect.get, arrow functions, methods, generators, and constructors are handled
 * accurately with zero custom parser.
 *
 * Known limit: indirect/mutual recursion (function A calls B which walks `.cause` back to A) and
 * code emitted inside template literal strings (such as generated client templates) are not seen.
 */

const LOOP_TYPES = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);
const ARRAY_METHODS = new Set(["every", "some", "map", "flatMap", "forEach", "reduce"]);

const literalKeyOf = (node) => {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
};

const isNamedMember = (node, name) => {
  if (node?.type !== "MemberExpression") return false;
  return literalKeyOf(node.property) === name;
};

const isCauseMember = (node) => isNamedMember(node, "cause");
const isErrorsMember = (node) => isNamedMember(node, "errors");

const CAUSE_KEYS = new Set(["cause", "errors"]);

const isReflectCauseGet = (node) =>
  node?.type === "CallExpression" &&
  isNamedMember(node.callee, "get") &&
  node.callee.object?.type === "Identifier" &&
  node.callee.object.name === "Reflect" &&
  node.arguments.length >= 2 &&
  CAUSE_KEYS.has(literalKeyOf(node.arguments[1]));

const isCauseDestructure = (node) =>
  node?.type === "ObjectPattern" &&
  node.properties.some((prop) => prop.type === "Property" && literalKeyOf(prop.key) === "cause");

const isCauseRead = (node) =>
  isCauseMember(node) || isErrorsMember(node) || isReflectCauseGet(node);

const childValuesOf = (node) => {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) out.push(...value);
    else out.push(value);
  }
  return out;
};

const containsCauseRead = (node, seen = new Set()) => {
  if (typeof node !== "object" || node === null || seen.has(node)) return false;
  seen.add(node);
  return isCauseRead(node) || childValuesOf(node).some((child) => containsCauseRead(child, seen));
};

const classMethodNameOf = (method) => {
  const classId = method.parent?.parent?.id;
  if (method.kind === "constructor" && classId?.type === "Identifier") return classId.name;
  return literalKeyOf(method.key);
};

const functionNameOf = (node) => {
  if (node.id?.type === "Identifier") return node.id.name;
  const parent = node.parent;
  if (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier")
    return parent.id.name;
  return parent?.type === "MethodDefinition" ? classMethodNameOf(parent) : undefined;
};

const isSelfCallee = (callee, name) =>
  (callee.type === "Identifier" && callee.name === name) ||
  (callee.object?.type === "ThisExpression" && isNamedMember(callee, name));

const isSelfCall = (node, name) =>
  name !== undefined &&
  (node.type === "CallExpression" || node.type === "NewExpression") &&
  isSelfCallee(node.callee, name);

const isErrorsCallbackRecursion = (node, name) =>
  name !== undefined &&
  node.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  ARRAY_METHODS.has(node.callee.property.name) &&
  isErrorsMember(node.callee.object) &&
  node.arguments.some((arg) => arg.type === "Identifier" && arg.name === name);

const isErrorsLoopUse = (node) => {
  const parent = node.parent?.type === "SpreadElement" ? node.parent.parent : node.parent;
  return (
    parent?.type === "AssignmentExpression" ||
    parent?.type === "CallExpression" ||
    (parent?.type === "ForOfStatement" && parent.right === node)
  );
};

function makeVisitors(context) {
  const frames = [{ name: undefined, loops: 0 }];
  const top = () => frames.at(-1);
  const reportLoop = (node) => {
    if (top().loops > 0) context.report({ node, messageId: "loop" });
  };
  const enterFn = (node) => frames.push({ name: functionNameOf(node), loops: 0 });
  const exitFn = () => frames.pop();
  const checkCall = (node) => {
    const { name } = top();
    if (isErrorsCallbackRecursion(node, name)) context.report({ node, messageId: "recurse" });
    else if (isSelfCall(node, name) && node.arguments.some((arg) => containsCauseRead(arg)))
      context.report({ node, messageId: "recurse" });
    if (isReflectCauseGet(node)) reportLoop(node);
  };
  return {
    FunctionDeclaration: enterFn,
    "FunctionDeclaration:exit": exitFn,
    FunctionExpression: enterFn,
    "FunctionExpression:exit": exitFn,
    ArrowFunctionExpression: enterFn,
    "ArrowFunctionExpression:exit": exitFn,
    MemberExpression(node) {
      if (isCauseMember(node) || (isErrorsMember(node) && isErrorsLoopUse(node))) reportLoop(node);
    },
    ObjectPattern(node) {
      if (isCauseDestructure(node)) reportLoop(node);
    },
    CallExpression: checkCall,
    NewExpression: checkCall,
    ...Object.fromEntries(
      [...LOOP_TYPES].flatMap((type) => [
        [type, () => (top().loops += 1)],
        [`${type}:exit`, () => (top().loops -= 1)],
      ]),
    ),
  };
}

export const noUnguardedCauseWalk = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      loop: "Walk `.cause` or `.errors` through `walkErrors` / `errorCausesOf` / `errorChainOf` instead of a loop.",
      recurse:
        "Walk `.cause` or `.errors` through `walkErrors` / `errorCausesOf` / `errorChainOf` instead of recursion.",
    },
  },
  create: makeVisitors,
};
