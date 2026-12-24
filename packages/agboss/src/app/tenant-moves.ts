import { inTenant } from "../flow/context/tenant-scope.js";
import type { TreeMoves } from "./tree-move-types.js";

/** `moves`, each as work on the data of its tree's tenant: what a pass writes outside its steps — records, history, events — is bound to it too. */
export const tenantMovesOf = (moves: TreeMoves): TreeMoves => ({
  first: (state, ...rest) => inTenant(state.tenantId, () => moves.first(state, ...rest)),
  resumed: (answer, ...rest) =>
    inTenant(answer.pause.tenantId, () => moves.resumed(answer, ...rest)),
  recovered: (tree, ...rest) => inTenant(tree.tenantId, () => moves.recovered(tree, ...rest)),
  endIfEnding: (tree) => inTenant(tree.tenantId, () => moves.endIfEnding(tree)),
  expired: (tree, ...rest) => inTenant(tree.tenantId, () => moves.expired(tree, ...rest)),
  unpaused: (state, ...rest) => inTenant(state.tenantId, () => moves.unpaused(state, ...rest)),
});
