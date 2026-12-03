import { Action, listOf, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { EditorialPlanDto } from "../dto/editorial-plan.dto.js";
import { SectionReviewDto } from "../dto/section-review.dto.js";

/**
 * Between two waves: maps the first wave's reviews — one per section, in the sections' order — to
 * what the second wave reads. Code, no model.
 */
@Action({
  name: "editorial-plan-action",
  description: "Turns the section reviews into the editorial plan",
  effect: "read-only",
  input: {
    reviews: listOf(SectionReviewDto),
  },
  output: EditorialPlanDto,
})
export class EditorialPlanAction implements ActionHandler<EditorialPlanAction> {
  execute(input: InputOf<EditorialPlanAction>): Promise<OutputOf<EditorialPlanAction>> {
    const titles = (ready: boolean): string =>
      input.reviews
        .filter((review) => review.ready === ready)
        .map((review) => review.title)
        .join(", ");
    return Promise.resolve({ rework: titles(false), ready: titles(true) });
  }
}
