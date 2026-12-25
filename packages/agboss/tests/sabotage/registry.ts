/**
 * The kept list of sabotages of the language's own claims (#1457, AC2): each one breaks ONE place of the analyser, the
 * effect and statelessness checkers, the scope runtime or the DTO validation — as a mutation shard's mutant would, but chosen:
 * the break a reviewer would fear most — and names the guarantee it attacks (`wiki/Guarantees.md`, S1–S9, statelessness, the
 * scope runtime, the DTOs). `run-sabotages.ts` runs every witness under it (`vitest.sabotage.config.ts`) and fails when no
 * witness fails: a sabotage no test catches is a guarantee nothing holds. `from` is the text of `file` that is broken, which
 * must be there once; `to` is what it becomes.
 */

/** What a sabotage attacks: a static guarantee of `wiki/Guarantees.md`, or one of the runtime halves it rests on. */
export type Attacked =
  | "S1"
  | "S2"
  | "S3"
  | "S4"
  | "S5"
  | "S6"
  | "S7"
  | "S8"
  | "S9"
  | "scope-runtime"
  | "dto"
  | "statelessness";

export interface Sabotage {
  /** A name that says the break. */
  readonly id: string;
  readonly attacks: Attacked;
  /** The package the file and the witnesses are of: the core by default. */
  readonly package?: "agboss-cli";
  /** The file of the package that is broken. */
  readonly file: string;
  readonly from: string;
  readonly to: string;
  /** Test files that must fail with it (each a file of `packages/agboss/tests`). */
  readonly witnesses: readonly string[];
}

const A = "src/flow/analyse/";
const R = "src/flow/analyse/rules/";
const ANALYSE = ["tests/flow/analyse", "tests/sweep-1366h/flow/analyse"];
const GUARD = "src/app/effect-guard.ts";
const GUARD_TESTS = [
  "tests/app/effect-guard.test.ts",
  "tests/app/effect-guard-app.test.ts",
  "tests/app/effect-guard-pins.test.ts",
  "tests/app/effect-guard-boundaries.test.ts",
];
const EFFECT_TESTS = [
  "tests/components/effect-rules.test.ts",
  "tests/components/service-effects.test.ts",
];

export const SABOTAGES: readonly Sabotage[] = [
  // S1: every node is reached and every path ends in a finish
  {
    id: "unreachable-node-not-reported",
    attacks: "S1",
    file: `${R}graph.ts`,
    from: ".filter((name) => !reachable.has(name))",
    to: ".filter(() => false)",
    witnesses: ANALYSE,
  },
  {
    id: "dead-end-not-reported",
    attacks: "S1",
    file: `${R}graph.ts`,
    from: ".filter((node) => !branches.has(node.name))",
    to: ".filter(() => false)",
    witnesses: ANALYSE,
  },
  {
    id: "a-flow-without-a-start-passes",
    attacks: "S1",
    file: `${R}graph.ts`,
    from: "if (context.graph.starts.length > 0) return [];",
    to: "return [];",
    witnesses: ANALYSE,
  },
  // S2: a node's inputs are there on every path to it
  {
    id: "absent-input-is-present",
    attacks: "S2",
    file: `${R}data-inputs.ts`,
    from: "slot.status === SlotStatus.Absent ||",
    to: "false ||",
    witnesses: ANALYSE,
  },
  {
    id: "maybe-input-is-present",
    attacks: "S2",
    file: `${R}data-inputs.ts`,
    from: "(field.isRequired && slot.status === SlotStatus.Maybe) ||",
    to: "false ||",
    witnesses: ANALYSE,
  },
  {
    id: "several-values-pass-for-one-field",
    attacks: "S2",
    file: `${R}data-inputs.ts`,
    from: "list.count > 1",
    to: "false",
    witnesses: ANALYSE,
  },
  // S3: an input is current
  {
    id: "outdating-cascade-stops-at-the-replaced-value",
    attacks: "S3",
    file: `${A}outdating.ts`,
    from: "if (!state.builtFrom.includes(cause)) continue;",
    to: "continue;",
    witnesses: ANALYSE,
  },
  // S4: oneOf, routers and arbiters are exhaustive
  {
    id: "unread-variant-passes",
    attacks: "S4",
    file: `${R}one-of.ts`,
    from: "return site.resolution.findings.map(",
    to: "return ([] as typeof site.resolution.findings).map(",
    witnesses: ANALYSE,
  },
  {
    id: "unbranched-one-of-output-passes",
    attacks: "S4",
    file: `${R}one-of.ts`,
    from: "if (variantsOf(output).length === 0 || found.has(node.name)) continue;",
    to: "continue;",
    witnesses: ANALYSE,
  },
  // S5: a flow's steps are bounded
  {
    id: "max-steps-below-worst-case-passes",
    attacks: "S5",
    file: `${A}strongly-connected.ts`,
    from: "if (!isCountLimit(maxSteps) || takesStepsLimit(graph)) return [];",
    to: "return [];",
    witnesses: ANALYSE,
  },
  {
    id: "a-path-over-max-steps-passes",
    attacks: "S5",
    file: `${A}steps.ts`,
    from: "if (steps === undefined || steps <= maxSteps) return [];",
    to: "return [];",
    witnesses: ANALYSE,
  },
  // S6: every action that wrote is undone, committed or the flow refuses
  {
    id: "uncompensated-action-not-reported",
    attacks: "S6",
    file: `${R}compensation-findings.ts`,
    from: 'return [violation("flow.uncompensated-action", message, [sidePath.node, ...missing, finish])];',
    to: 'return [violation("flow.committer-unreachable", message, [sidePath.node, ...missing, finish])];',
    witnesses: ANALYSE,
  },
  {
    id: "compensation-walk-stops-silently",
    attacks: "S6",
    file: `${A}compensation-walk.ts`,
    from: "return { findings: withoutDoubled(found), isTooLarge: true, states: seen.size };",
    to: "return { findings: withoutDoubled(found), isTooLarge: false, states: seen.size };",
    witnesses: ANALYSE,
  },
  {
    id: "repeated-action-counted-once",
    attacks: "S6",
    file: `${A}compensation-state.ts`,
    from: "const isSeveral = isSeveralAtOnce || stillOpen(state).includes(action);",
    to: "const isSeveral = false as boolean;",
    witnesses: ANALYSE,
  },
  // S7: a limit's side path cannot spend
  {
    id: "spending-dependency-not-seen",
    attacks: "S7",
    file: `${R}limit-handler-spend.ts`,
    from: "if (spendsItself(dep)) return dep;",
    to: "if (false as boolean) return dep;",
    witnesses: ANALYSE,
  },
  {
    id: "spend-behind-a-service-not-seen",
    attacks: "S7",
    file: `${R}limit-handler-spend.ts`,
    from: "const deeper = spendingBehind(dep, seen);",
    to: "const deeper = undefined;",
    witnesses: ANALYSE,
  },
  {
    id: "history-input-reads-without-sources",
    attacks: "S3",
    file: `${A}outdating.ts`,
    from: "builtFrom: readSlots(scope, edge.from, provenance)",
    to: "builtFrom: []",
    witnesses: ANALYSE,
  },
  {
    id: "outdating-cascade-never-starts",
    attacks: "S3",
    file: `${A}outdating.ts`,
    from: "const queue = [...replaced];",
    to: "const queue: SlotKey[] = [];",
    witnesses: ANALYSE,
  },
  {
    id: "unnamed-child-finish-passes",
    attacks: "S4",
    file: `${R}one-of.ts`,
    from: "const missing = child.finishes.filter((finish) => !named.includes(finish));",
    to: "const missing: typeof named = [];",
    witnesses: ANALYSE,
  },
  {
    id: "arbiter-target-unjudged-passes",
    attacks: "S4",
    file: `${R}arbiters.ts`,
    from: ".filter((target) => !covered.includes(target))",
    to: ".filter(() => false)",
    witnesses: ANALYSE,
  },
  {
    id: "router-route-missing-passes",
    attacks: "S4",
    file: `${R}routers.ts`,
    from: "if (notDeclared.length > 0 || notInFlow.length > 0) {",
    to: "if (false as boolean) {",
    witnesses: ANALYSE,
  },
  {
    id: "workflow-without-execution-budget-passes",
    attacks: "S8",
    file: "src/budgets/budget-rules.ts",
    from: ".filter((workflow) => !isCovered(workflow, execution, application.budgetOverlays))",
    to: ".filter(() => false)",
    witnesses: ["tests/budgets/budgets.test.ts", "tests/budgets/budget-rules-units.test.ts"],
  },
  // S9: effects are accounted for
  {
    id: "read-only-step-reaches-write",
    attacks: "S9",
    file: "src/components/effect-rules.ts",
    from: 'if (effect === "read-only" && reached.length > 0)',
    to: 'if (effect === "read-only" && (reached.length as number) < 0)',
    witnesses: EFFECT_TESTS,
  },
  {
    id: "guard-body-may-write",
    attacks: "S9",
    file: GUARD,
    from: 'body: ["pure", "reads"],',
    to: 'body: ["pure", "reads", "writes-db"],',
    witnesses: GUARD_TESTS,
  },
  {
    id: "guard-never-enforces-idempotent",
    attacks: "S9",
    file: GUARD,
    from: 'return component?.effect === "idempotent" || component?.effect === "read-only";',
    to: "return false;",
    witnesses: GUARD_TESTS,
  },
  {
    id: "guard-second-external-write-passes",
    attacks: "S9",
    file: GUARD,
    from: "return scope.externalWrites > 1;",
    to: "return scope.externalWrites > 2;",
    witnesses: GUARD_TESTS,
  },
  {
    id: "run-once-callback-leaves-the-component",
    attacks: "S9",
    file: "src/app/idempotency.ts",
    from: "asThisComponent(scoped)",
    to: "scoped",
    witnesses: GUARD_TESTS,
  },
  // the scope runtime
  {
    id: "runtime-cascade-stops-at-the-replaced-value",
    attacks: "scope-runtime",
    file: "src/flow/runtime/outdating.ts",
    from: "for (const valueId of reachedFrom(older, rest))",
    to: "for (const valueId of [older.valueId])",
    witnesses: [
      "tests/flow/runtime/outdating.test.ts",
      "tests/flow/runtime/outdating-step.test.ts",
    ],
  },
  // the DTOs
  {
    id: "dto-check-failure-passes",
    attacks: "dto",
    file: "src/dto/schema.ts",
    from: "for (const issue of runCheck(check, value)) {",
    to: "for (const issue of [] as readonly Issue[]) {",
    witnesses: ["tests/dto/validate-keytext.test.ts", "tests/dto/standard.test.ts"],
  },
  // statelessness (#1460), in agboss-cli: the source analysis `agboss check` runs
  {
    id: "instance-field-written-after-construction-passes",
    attacks: "statelessness",
    package: "agboss-cli",
    file: "src/analysis/state.ts",
    from: "(write) => write.root.kind === ts.SyntaxKind.ThisKeyword && write.member !== undefined,",
    to: "() => false,",
    witnesses: ["tests/analysis/state.test.ts"],
  },
  {
    id: "mutable-static-passes",
    attacks: "statelessness",
    package: "agboss-cli",
    file: "src/analysis/state.ts",
    from: "...declared.map((member) =>",
    to: "...[].map((member: ts.PropertyDeclaration) =>",
    witnesses: ["tests/analysis/state.test.ts"],
  },
  {
    id: "module-state-in-a-helper-passes",
    attacks: "statelessness",
    package: "agboss-cli",
    file: "src/analysis/state.ts",
    from: "if (isModuleVariable(project, declaration))",
    to: "if (false as boolean)",
    witnesses: ["tests/analysis/state.test.ts"],
  },
  {
    id: "state-found-once-per-kind-and-name-not-at-all",
    attacks: "statelessness",
    package: "agboss-cli",
    file: "src/analysis/state.ts",
    from: "...instanceFindings(project, component),",
    to: "...[] as StateFinding[],",
    witnesses: ["tests/analysis/state.test.ts"],
  },
  {
    id: "a-write-in-run-once-passes-for-an-external-service",
    attacks: "S9",
    package: "agboss-cli",
    file: "src/analysis/effects/writes.ts",
    from: 'if (scope === "runOnce") return effect === "writes-db" || effect === "writes-idempotent";',
    to: 'if (scope === "runOnce") return true;',
    witnesses: ["tests/analysis/effects.test.ts"],
  },
  {
    id: "a-write-outside-any-guard-passes",
    attacks: "S9",
    package: "agboss-cli",
    file: "src/analysis/effects/writes.ts",
    from: 'return scope === "fenced" && effect === "writes-idempotent";',
    to: "return true;",
    witnesses: ["tests/analysis/effects.test.ts"],
  },
];
