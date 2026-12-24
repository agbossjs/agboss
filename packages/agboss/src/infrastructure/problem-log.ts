import type { RecoveryProblem } from "../app/recover-root.js";
import type { FrameworkLog } from "./logger.js";

/** What a removal of old rows that failed is told with, beside its text. */
export interface FailedRemoval {
  /** The kind of rows and of failure: the same at every look, whatever the text names. */
  readonly about: string;
  /** Whether the look only waits to try again what an earlier one named. */
  readonly isKnown: boolean;
}

/** How many problems an instance remembers it told: past it, the one unseen for longest is forgotten and told again. */
const MOST_REMEMBERED = 10_000;

/**
 * The problems one instance's recovery sweep met, each told once: a look comes back every 30 seconds, and meets most of them
 * again. One is known by its code and what it is about, not by its text, which may hold a count or the time of the next try.
 */
export class ProblemLog {
  /** The ones told, the last seen last. */
  readonly #told = new Set<string>();

  constructor(
    private readonly log: FrameworkLog,
    private readonly most = MOST_REMEMBERED,
  ) {}

  /** How many are remembered. */
  get size(): number {
    return this.#told.size;
  }

  /** Tells the problem unless it was told; `isKnown`: only what was told before still waits, so it is detail. */
  tell(problem: RecoveryProblem, isKnown = false): void {
    const { code, text, executionId, tenantId } = problem;
    if (this.#wasTold(JSON.stringify([code, isKnown, problem.about ?? text]))) return;
    const subject = { executionId, tenantId };
    if (isKnown) this.log.debug?.(code, text, subject);
    else if (problem.isBroken) this.log.error(code, text, subject);
    else this.log.warn(code, text, subject);
  }

  #wasTold(key: string): boolean {
    const wasTold = this.#told.delete(key);
    this.#told.add(key);
    if (this.#told.size > this.most) {
      const [oldest] = this.#told;
      if (oldest !== undefined) this.#told.delete(oldest);
    }
    return wasTold;
  }
}
