import type { EntityManager } from "typeorm";

// A package or manifest can register files and only then apply settings. Publish
// once from the final rows. Each transaction attempt has its own manager.
const publications = new WeakMap<EntityManager, Set<number>>();

export function publishJudgingData(manager: EntityManager, problemId: number): void {
  let ids = publications.get(manager);
  if (!ids) publications.set(manager, (ids = new Set()));
  ids.add(problemId);
}

export function takePublications(manager: EntityManager) {
  const ids = publications.get(manager);
  publications.delete(manager);
  return ids && [...ids].sort((a, b) => a - b);
}
