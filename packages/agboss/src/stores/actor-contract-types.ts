/** What a store that names actors is written with (#1471): the guard of its writes, the walkers of its shapes, the references they lose. */
export {
  ActorGuard,
  anonymisingMap,
  type ActorGuardKeys,
  type RewriteBook,
  type RewriteRow,
} from "../core/actors/actor-guard.js";
export { erasedReferencesOf, withoutReferences } from "../core/actors/actor-references.js";
export {
  actorIdsOf,
  ActorShape,
  rewrittenActors,
  type ActorMap,
} from "../core/actors/actor-shapes.js";
