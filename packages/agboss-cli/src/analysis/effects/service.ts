import ts from "typescript";
import type { SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { ambientIo, closureOf, foreignImports } from "./code.js";
import { decoratorNamed, depsOf, statedEffect, type Dep } from "./declared.js";
import { at, isReadOnlyKind, PURE_FRAMEWORK, PURE_NODE, type EffectFinding } from "./model.js";

/**
 * `[effect.service-undeclared]` (decisions 48 & 57): an `@Injectable` that says nothing but holds a
 * client — rules 1 and 2 from its `deps` and constructor, rules 3 and 4 from its code and the helper
 * modules it imports.
 */

/** The reasons one dependency gives a service that says nothing: a client it holds. */
function depReason(dep: Dep): string | undefined {
  if (dep.kind === "framework" && !PURE_FRAMEWORK.has(dep.name))
    return `its deps reach ${dep.name}, a framework token that does I/O`;
  if (dep.kind === "package") return `its deps reach ${dep.name}, a third-party client`;
  if (dep.kind !== "project") return undefined;
  if (ts.isVariableDeclaration(dep.declaration)) return `its deps reach the token ${dep.name}`;
  const isPort =
    ts.isClassDeclaration(dep.declaration) && decoratorNamed(dep.declaration, "Port") !== undefined;
  return isPort ? `its deps reach the port ${dep.name}` : undefined;
}

/** The component of a project class that is a service; undefined for any other class. */
function serviceOf(
  project: SourceProject,
  declaration: ts.Declaration,
): SourceComponent | undefined {
  if (!ts.isClassDeclaration(declaration)) return undefined;
  const decorator = decoratorNamed(declaration, "Injectable");
  if (decorator === undefined) return undefined;
  return {
    file: project.pathOf(declaration.getSourceFile()) ?? "",
    className: declaration.name?.text ?? "default",
    decorator: "Injectable",
    declaration,
    decoratorNode: decorator,
  };
}

/** The reasons the deps of a service that says nothing, and of the undeclared services below it, give. */
function undeclaredReasons(
  project: SourceProject,
  component: SourceComponent,
  seen: Set<ts.Declaration>,
): readonly string[] {
  const reasons: string[] = [];
  for (const dep of depsOf(project, component)) {
    const own = depReason(dep);
    if (own !== undefined) reasons.push(own);
    if (dep.kind !== "project" || seen.has(dep.declaration)) continue;
    seen.add(dep.declaration);
    const below =
      statedEffect(dep.declaration, project) === undefined
        ? serviceOf(project, dep.declaration)
        : undefined;
    if (below !== undefined) reasons.push(...undeclaredReasons(project, below, seen));
  }
  return [...new Set(reasons)];
}

/** Rules 3–4: the ambient I/O and the foreign runtime imports a service or its helpers hold. */
function codeReasons(project: SourceProject, component: SourceComponent): readonly string[] {
  const closure = closureOf(project, component.declaration);
  const reasons: string[] = [];
  const ambient = ambientIo(project, closure.statements);
  if (ambient.length > 0) reasons.push(`its code uses ${ambient.join(", ")}`);
  const imports = foreignImports(project, closure.files, (module) => PURE_NODE.has(module));
  if (imports.length > 0) reasons.push(`its code loads ${imports.join(", ")}`);
  return reasons;
}

/** The finding of a service that holds a client and says nothing. */
export function serviceFindings(
  project: SourceProject,
  component: SourceComponent,
): EffectFinding[] {
  if (component.decorator !== "Injectable") return [];
  // a FileRedactor or a FileTranscriber is read-only by kind: it states no effect, `ambientFindings` and `kindFindings` read it
  if (isReadOnlyKind(component)) return [];
  if (statedEffect(component.declaration, project) !== undefined) return [];
  const reasons = [
    ...undeclaredReasons(project, component, new Set()),
    ...codeReasons(project, component),
  ];
  if (reasons.length === 0) return [];
  return [
    {
      code: "effect.service-undeclared",
      component,
      ...at(project, component.decoratorNode),
      message: `${component.className} says nothing of what it does to the outside world, and ${reasons.join("; ")} — declare @Injectable({ effect: "pure" | "reads" | "writes-idempotent" | "writes-db" | "writes-external" })`,
    },
  ];
}
