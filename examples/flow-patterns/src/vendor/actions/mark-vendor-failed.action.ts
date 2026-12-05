import { Action, type ActionHandler, type InputOf, type OutputOf } from "@agboss/core";
import { VendorCheckFailedDto } from "../dto/vendor-check-failed.dto.js";
import { VendorDto } from "../dto/vendor.dto.js";

/**
 * The child's soft failure: a check that failed becomes a result of its own, so one failed vendor
 * does not cancel the others — the parent's join gets every vendor's result.
 */
@Action({
  name: "mark-vendor-failed-action",
  description: "Records that a vendor could not be checked",
  effect: "read-only",
  input: {
    vendor: VendorDto,
  },
  output: VendorCheckFailedDto,
})
export class MarkVendorFailedAction implements ActionHandler<MarkVendorFailedAction> {
  execute(input: InputOf<MarkVendorFailedAction>): Promise<OutputOf<MarkVendorFailedAction>> {
    return Promise.resolve({ name: input.vendor.name, reason: "the check failed" });
  }
}
