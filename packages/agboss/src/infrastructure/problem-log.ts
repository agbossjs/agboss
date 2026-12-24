import type { RecoveryProblem } from "../app/recover-root.js";
import type { FrameworkLog } from "./logger.js";

/** What a removal of old rows that failed is told with, beside its text. */
export interface FailedRemoval {
  /** The kind of rows and of failure, with each record it names: the same at every look, whatever count or time the text holds. */
  readonly about: readonly string[];
  /** Whether the look only waits to try again what an earlier one named. */
  readonly isKnown: boolean;
}

/** How many subjects an instance remembers it told: past it, the one unseen for longest is forgotten and told again. */
const MOST_REMEMBERED = 10_000;

/**
 * The problems one instance's recovery sweep met, each told once: a look comes back every 30 seconds, and meets most of them
 * again. One is known by its code and what it is about (a kind of failure, the records it names), not by its text, which may
 * hold a count or the time of the next try; it is told again when a record is new.
 */
export class ProblemLog {
  /** The subjects told, the last seen last. */
  readonly #told = new Set<string>();

  constructor(
    private readonly log: FrameworkLog,
    private readonly most = MOST_REMEMBERED,
  ) {}

  /** How many are remembered. */
  get size(): number {
    return this.#told.size;
  }

  /** Tells the problem unless all it is about was told; `isKnown`: only what was told before still waits, so it is detail. */
  tell(problem: RecoveryProblem, isKnown = false): void {
    const { code, text, about = [text], executionId, tenantId } = problem;
    const news = about.filter((one) => this.#isNew(JSON.stringify([code, isKnown, one])));
    if (news.length === 0) return;
    const subject = { executionId, tenantId };
    if (isKnown) this.log.debug?.(code, text, subject);
    else if (problem.isBroken) this.log.error(code, text, subject);
    else this.log.warn(code, text, subject);
  }

  /** Whether the subject was not told, or forgotten; it is the last seen now. */
  #isNew(key: string): boolean {
    const wasTold = this.#told.delete(key);
    this.#told.add(key);
    if (this.#told.size > this.most) {
      const [oldest] = this.#told;
      if (oldest !== undefined) this.#told.delete(oldest);
    }
    return !wasTold;
  }
}
