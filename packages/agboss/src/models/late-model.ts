import type { BaseChatModel } from "../langchain-adapter/models.js";

/** A chat model made on its first call, once: a failed make is not kept, the next call makes it again. */
export class LateModel {
  #made: Promise<BaseChatModel> | undefined;

  constructor(private make: () => Promise<BaseChatModel>) {}

  /** Every model it makes is `wrap`ped (metering, #1612): the models of a bound copy, which shares it, too. */
  through(wrap: (chat: BaseChatModel) => BaseChatModel): void {
    const made = this.make;
    this.make = async () => wrap(await made());
  }

  get(): Promise<BaseChatModel> {
    this.#made ??= this.make().catch((error: unknown) => {
      this.#made = undefined;
      throw error;
    });
    return this.#made;
  }
}
