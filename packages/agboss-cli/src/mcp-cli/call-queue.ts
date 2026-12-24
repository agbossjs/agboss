/**
 * Which calls of the MCP server run at once (#1625). Calls start in the order they came. Those that change nothing run
 * together, up to a limit; one that can write runs alone, so no call reads files another is half way through writing.
 */
interface Waiting {
  readonly alone: boolean;
  readonly start: () => void;
  readonly refuse: (reason: Error) => void;
}

export class CallQueue {
  private readonly waiting: Waiting[] = [];
  private running = 0;
  private isAloneRunning = false;
  private closed: Error | undefined;

  constructor(private readonly limit: number) {}

  /** Runs `body` when its turn comes; a call whose signal is aborted before that never runs. */
  async run<T>(alone: boolean, signal: AbortSignal, body: () => Promise<T>): Promise<T> {
    await this.turn(alone, signal);
    try {
      return await body();
    } finally {
      this.running -= 1;
      this.isAloneRunning = false;
      this.startNext();
    }
  }

  /** Ends the wait of every call that has not begun, and of those to come, with `reason`; the running ones go on. */
  close(reason: Error): void {
    this.closed = reason;
    for (const one of this.waiting.splice(0)) one.refuse(reason);
  }

  private turn(alone: boolean, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const leave = (): void => {
        this.waiting.splice(this.waiting.indexOf(one), 1);
        reject(signal.reason as Error);
        // the one that left may have been what the next were waiting behind
        this.startNext();
      };
      const one: Waiting = {
        alone,
        start: () => {
          signal.removeEventListener("abort", leave);
          resolve();
        },
        refuse: (reason) => {
          signal.removeEventListener("abort", leave);
          reject(reason);
        },
      };
      signal.throwIfAborted();
      if (this.closed !== undefined) throw this.closed;
      signal.addEventListener("abort", leave, { once: true });
      this.waiting.push(one);
      this.startNext();
    });
  }

  private canStart(next: Waiting): boolean {
    return next.alone ? this.running === 0 : !this.isAloneRunning && this.running < this.limit;
  }

  private startNext(): void {
    for (let next = this.waiting[0]; next !== undefined; next = this.waiting[0]) {
      if (!this.canStart(next)) return;
      this.waiting.shift();
      this.running += 1;
      this.isAloneRunning = next.alone;
      next.start();
    }
  }
}
