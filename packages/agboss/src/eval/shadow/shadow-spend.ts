import type { ModelEndEvent } from "../../core/observability.js";
import type { ExecutionObserver } from "../../core/observer-hooks.js";

/**
 * What one replay's model calls spent (#1477): every model call of its instance, heard at its end — the agents', the
 * routers', the judges' — whether the replay finished, failed or was halted, so the shared cap counts a failed replay too.
 */
export class ShadowSpend implements ExecutionObserver {
  #usd = 0;
  #tokens = 0;

  get usd(): number {
    return this.#usd;
  }

  get tokens(): number {
    return this.#tokens;
  }

  onModelEnd(event: ModelEndEvent): void {
    this.#usd += event.costUsd;
    this.#tokens += event.usage.inputTokens + event.usage.outputTokens;
  }
}
