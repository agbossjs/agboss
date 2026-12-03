import { Tool } from "@agboss/core";
import { AccountClosedDto, AccountClosureDto } from "../dto/account-closure.dto.js";

/** Closes an account — on the desk's agent so a model can ask; its interceptor blocks every call. */
@Tool({
  name: "close-account-tool",
  description: "Closes a customer's account",
  effect: "at-least-once",
  reason:
    "an interceptor blocks every call, so it never runs; closing a closed account again changes nothing",
  input: AccountClosureDto,
  output: AccountClosedDto,
})
export class CloseAccountTool {
  execute(): Promise<AccountClosedDto> {
    return Promise.resolve({ closed: true });
  }
}
