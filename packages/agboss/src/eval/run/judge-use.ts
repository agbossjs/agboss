import type { AppDeps } from "../../app/app-deps.js";
import type { Class } from "../../components/injection.js";
import { checkedJudgeOf } from "../../components/judge-parts.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { ModelKind } from "../../models/model-kind.js";
import { modelProviderOf } from "../../models/model-provider.decorator.js";
import { bindingOf } from "./judge-check.js";
import type { EvalModelUse } from "./ran-on.js";

/**
 * The model a model judge of the suite runs on, as the report's `judges` says (a code judge has
 * none): the judge's pinned provider, else the suite's, else the application's default (`default`).
 */
export function judgeUseOf(
  deps: AppDeps,
  judge: Class<object>,
  suiteProvider: Class | undefined,
): EvalModelUse | undefined {
  const { meta } = checkedJudgeOf(`eval judge`, judge);
  const binding = bindingOf(deps, meta, suiteProvider);
  if (binding === undefined) return undefined;
  const pinned = meta.modelProvider ?? suiteProvider;
  const provider =
    pinned === undefined
      ? binding.kind === ModelKind.Chat
        ? (binding.chat.settings.modelProvider ?? "default")
        : "default"
      : modelProviderOf(pinned).name;
  const modelSnapshot = deps.config.judges?.[meta.name]?.modelSnapshot;
  return {
    component: meta.name,
    kind: ComponentKind.Judge,
    model: binding.model,
    provider,
    ...(modelSnapshot === undefined ? {} : { modelSnapshot }),
  };
}
