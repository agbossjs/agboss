import type { ActionSpec, Path, Program, Read, Script, Slot } from "./program.js";

/**
 * #1456: the reference interpreter. It runs a `Program` (the data the generator draws) under a `Script`
 * with no LangGraph, no runtime, no model and no analyser: a scope of values, each with an id and the ids
 * it was built from, in memory. It is the executable definition of what the grammar's constructs mean:
 *
 * - a node reads its declared slots from the current values; a required slot that is not current is a
 *   fault — `missing` (never written, or never written on this path) or `outdated` (written, then
 *   replaced or built from something replaced) — and the run stops there;
 * - a write replaces the older value of its slot and outdates every current value built from the replaced
 *   one, recursively (#271); the new value is never outdated by its own write;
 * - `.inParallel([…]).join()`: every branch reads the scope as it was at the launch; the join writes
 *   all answers in one step, so no answer is outdated by a sibling's; a `skip` branch that fails leaves its
 *   slot empty, any other failure fails the launch; a failed branch writes nothing;
 * - a failed action writes nothing; its `.onError` side path (or the join's, for a launch) runs from the
 *   scope as it was, otherwise the run fails;
 * - a router continues on the route the script picks, and a finish ends the run.
 */

export type Outcome =
  | { readonly kind: "finished"; readonly finish: string }
  | { readonly kind: "failed"; readonly at: string };

/** A required read that found no current value. The interpreter goes on past it, so a later fault has its witness too. */
export interface ReadFault {
  readonly at: string;
  readonly fault: "missing" | "outdated";
  readonly slot: Slot;
}

export interface ScopeEntry {
  readonly slot: Slot;
  readonly producer: string;
  /** The slots of the values it is still built from (the current sources). */
  readonly builtFrom: readonly Slot[];
}

export interface Execution {
  readonly outcome: Outcome;
  /** Every required read that found no current value, in the order the run met them. */
  readonly faults: readonly ReadFault[];
  /** What each visited node saw, per declared slot: whether a current value arrived. */
  readonly visits: ReadonlyMap<string, Readonly<Record<string, boolean>>>;
  /** The nodes in the order the run reached them (a launch's branches in listing order). */
  readonly path: readonly string[];
  readonly scope: readonly ScopeEntry[];
  /** The steps the worst case bounds: every node visited but the start and the finish. */
  readonly steps: number;
}

interface Value {
  readonly id: number;
  readonly slot: Slot;
  readonly producer: string;
  readonly builtFrom: readonly number[];
}

class Scope {
  private readonly values = new Map<number, Value>();
  private readonly current = new Map<Slot, number>();
  private readonly latest = new Set<Slot>();

  /** `current`, `outdated` (written before, no longer current) or `absent`. */
  status(slot: Slot): "current" | "outdated" | "absent" {
    if (this.current.has(slot)) return "current";
    return this.latest.has(slot) ? "outdated" : "absent";
  }

  idOf(slot: Slot): number | undefined {
    return this.current.get(slot);
  }

  /** One write of several values at once (a step writes one, a join all its answers). */
  write(entries: readonly { producer: string; slot: Slot; read: readonly number[] }[]): void {
    const slots = entries.map((entry) => entry.slot);
    const queue = slots.flatMap((slot) => this.current.get(slot) ?? []);
    const outdated = new Set(queue);
    for (const slot of slots) this.current.delete(slot);
    for (let cause = queue.shift(); cause !== undefined; cause = queue.shift()) {
      for (const [slot, id] of [...this.current]) {
        if (!this.values.get(id)?.builtFrom.includes(cause)) continue;
        this.current.delete(slot);
        outdated.add(id);
        queue.push(id);
      }
    }
    const live = new Set(this.current.values());
    for (const entry of entries) {
      const id = this.values.size + 1;
      const builtFrom = [...new Set(entry.read)].filter((source) => live.has(source));
      this.values.set(id, { id, slot: entry.slot, producer: entry.producer, builtFrom });
      this.current.set(entry.slot, id);
      this.latest.add(entry.slot);
    }
  }

  entries(): readonly ScopeEntry[] {
    return [...this.current.entries()]
      .map(([slot, id]): ScopeEntry => {
        const value = this.values.get(id);
        return {
          slot,
          producer: value?.producer ?? "",
          builtFrom: (value?.builtFrom ?? [])
            .flatMap((source) => this.values.get(source)?.slot ?? [])
            .sort(),
        };
      })
      .sort((first, second) => first.slot.localeCompare(second.slot));
  }
}

/** Meanings that can be changed to see the comparison with the runtime notice (the mutation check of AC2). */
export interface Semantics {
  /** A skipped branch that failed still counts as answered: its slot is written. */
  readonly skippedBranchWrites?: boolean;
}

export function interpret(program: Program, script: Script, semantics: Semantics = {}): Execution {
  const scope = new Scope();
  const visits = new Map<string, Record<string, boolean>>();
  const faults: ReadFault[] = [];
  const path: string[] = ["start"];
  scope.write([{ producer: "start", slot: "m", read: [] }]);
  const fails = new Set(script.fails);
  const finishes = new Set(finishesOf(program.path));

  /** What a node reads: the ids of its current values; a required one that is not current is a fault. */
  const read = (node: string, reads: readonly Read[]): readonly number[] => {
    const saw: Record<string, boolean> = {};
    const ids: number[] = [];
    for (const one of reads) {
      const id = scope.idOf(one.slot);
      saw[one.slot] = id !== undefined;
      if (id !== undefined) ids.push(id);
      else {
        // an outdated value is never read, optional or not (#271); an empty optional slot is fine
        const status = scope.status(one.slot);
        if (status === "outdated" || !one.optional)
          faults.push({
            at: node,
            fault: status === "outdated" ? "outdated" : "missing",
            slot: one.slot,
          });
      }
    }
    visits.set(node, saw);
    path.push(node);
    return ids;
  };

  const runAction = (action: ActionSpec): { failed: boolean; ids: readonly number[] } => {
    const ids = read(action.id, action.reads);
    return { failed: fails.has(action.id), ids };
  };

  const walk = (current: Path): Outcome => {
    for (const step of current.steps) {
      if (step.t === "act") {
        const ran = runAction(step.action);
        if (ran.failed) {
          if (step.onError === undefined) return { kind: "failed", at: step.action.id };
          return walk(step.onError);
        }
        scope.write([{ producer: step.action.id, slot: step.action.writes, read: ran.ids }]);
      } else {
        // every branch reads the scope as it was at the launch; the join writes the answers in one step
        const ran = step.branches.map((branch) => ({ branch, ...runAction(branch.action) }));
        const broken = ran.find((one) => one.failed && !one.branch.skip);
        const settled = ran
          .filter((one) => !one.failed || semantics.skippedBranchWrites === true)
          .map((one) => ({
            producer: one.branch.action.id,
            slot: one.branch.action.writes,
            read: one.ids,
          }));
        // a launch that fails keeps the answers that settled: the join's side path reads them
        scope.write(settled);
        if (broken !== undefined) {
          if (step.onError === undefined) return { kind: "failed", at: broken.branch.action.id };
          return walk(step.onError);
        }
      }
    }
    if (current.end.t === "finish") {
      read(current.end.finish.id, [{ slot: current.end.finish.reads, optional: false }]);
      return { kind: "finished", finish: current.end.finish.id };
    }
    const { router, routes } = current.end;
    visits.set(router.id, {});
    path.push(router.id);
    const chosen = routes[(script.routes[router.id] ?? 0) % routes.length];
    if (chosen === undefined) throw new TypeError("a router without routes");
    return walk(chosen);
  };

  const outcome = walk(program.path);
  const steps = path.filter((node) => node !== "start" && !finishes.has(node)).length;
  return { outcome, faults, visits, path, scope: scope.entries(), steps };
}

/** Every script of a program: each router's route, each action failing or not. Exponential; programs are small. */
export function scriptsOf(
  routers: readonly { readonly id: string; readonly routes: number }[],
  failable: readonly string[],
  limit = 4096,
): readonly Script[] {
  let scripts: { routes: Record<string, number>; fails: string[] }[] = [{ routes: {}, fails: [] }];
  for (const router of routers)
    scripts = scripts.flatMap((one) =>
      Array.from({ length: router.routes }, (_, route) => ({
        routes: { ...one.routes, [router.id]: route },
        fails: one.fails,
      })),
    );
  for (const id of failable)
    scripts = scripts.flatMap((one) => [one, { routes: one.routes, fails: [...one.fails, id] }]);
  return scripts.slice(0, limit);
}

function finishesOf(path: Path): readonly string[] {
  const own = path.steps.flatMap((step) =>
    step.onError === undefined ? [] : finishesOf(step.onError),
  );
  return [
    ...own,
    ...(path.end.t === "finish" ? [path.end.finish.id] : path.end.routes.flatMap(finishesOf)),
  ];
}
