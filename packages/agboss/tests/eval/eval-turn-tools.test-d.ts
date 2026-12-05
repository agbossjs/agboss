/** #886: a turn states its own tool expectations; a variant does not (its run is judged by its relation). */
import { expectTypeOf, it } from "vitest";
import {
  toolCall,
  turn,
  variant,
  type EvalToolExpectations,
  type EvalTurn,
} from "../../src/eval/index.js";
import { sameRoute } from "../../src/eval/index.js";
import { GetOrderTool } from "../flow/fixtures/eval-desk.fixture.js";

it("pins turn(input, { tools }) and a variant without tools", () => {
  const one = turn({ text: "Hi" }, { tools: { required: [toolCall(GetOrderTool)] } });
  expectTypeOf(one).toExtend<EvalTurn>();
  expectTypeOf<EvalTurn["tools"]>().toEqualTypeOf<EvalToolExpectations | undefined>();
  const reworded = variant({ text: "Hi" }, sameRoute());
  expectTypeOf(reworded).not.toHaveProperty("tools");
  // @ts-expect-error — a variant takes no tools: its relation judges it
  variant({ text: "Hi" }, sameRoute(), { tools: {} });
});
