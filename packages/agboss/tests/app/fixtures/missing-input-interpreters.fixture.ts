/** The missing-input ask's application with an interpreter of its replies: one that decides by code, one by a chat model. */
import { Application } from "../../../src/application/application.js";
import {
  ChannelInterpretation,
  ChannelInterpreter,
  type ChannelInterpreterInput,
} from "../../../src/channels/channel-interpreter.js";
import type { Class } from "../../../src/components/injection.js";
import { HoldReason, inline } from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { AskE2eWorkflow, AskOpsChannel } from "./missing-input-ask.fixture.js";

/** The replies the code interpreter was given. */
export const interpreted: string[] = [];

/** Reads "pay <amount> for <order>, <note>"; anything else is not understood. */
@ChannelInterpreter({ name: "ask-code-channel-interpreter" })
export class AskCodeInterpreter {
  interpret({
    reply,
  }: ChannelInterpreterInput<AskCodeInterpreter>): ChannelInterpretation<unknown> {
    interpreted.push(reply);
    const said = /^pay (\d+) for (\S+), (.+)$/u.exec(reply);
    return said === null
      ? ChannelInterpretation.notUnderstood("no order in it")
      : ChannelInterpretation.understood({
          order: { orderId: said[2], amount: Number(said[1]) },
          note: { note: said[3] },
        });
  }
}

@ChannelInterpreter({
  name: "ask-model-channel-interpreter",
  model: "test/ask-reader",
  prompt: inline("Read the order and the note out of the reply."),
})
export class AskModelInterpreter {}

const declared = (channelInterpreter: Class) => ({
  version: "1.0.0",
  modelProvider: TestModelProvider,
  defaults: { models: { maxTokens: 4096 } },
  storage: sqliteTestStorage({ keyed: false }),
  workflows: [AskE2eWorkflow],
  providers: [AskOpsChannel],
  budgets: TEST_BUDGETS,
  holdPolicy: {
    [HoldReason.RequiredInputMissing]: { ask: { channel: AskOpsChannel, channelInterpreter } },
  },
});

@Application({ name: "ask-code-application", ...declared(AskCodeInterpreter) })
export class AskCodeApplication {}

@Application({ name: "ask-model-application", ...declared(AskModelInterpreter) })
export class AskModelApplication {}

/** Decorated by nothing: no interpreter. */
class PlainReader {
  interpret(): undefined {
    return undefined;
  }
}

/** An application the assembly refuses: its ask names a class that is no `@ChannelInterpreter`. */
@Application({ name: "ask-plain-application", ...declared(PlainReader) })
export class AskPlainApplication {}
