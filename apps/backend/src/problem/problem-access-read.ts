import type { ObjectLiteral, Repository, SelectQueryBuilder } from "typeorm";

import type { ProblemEntity } from "./problem.entity";

import { refreshRequestAccess } from "../access/access-transaction";
import { UserEntity } from "../user/user.entity";

/** Join the current role to the problem or submission being authorized.
 * Cache eligibility does not affect whether the actor must be refreshed. */
export async function readWithViewer<T extends ObjectLiteral>(
  query: SelectQueryBuilder<T>,
  user: UserEntity,
  fields: string[]
): Promise<T | null> {
  if (user)
    query
      .leftJoinAndMapOne(`${query.alias}.viewer`, UserEntity, "viewer", "viewer.id = :viewer", { viewer: user.id })
      .select([...fields, "viewer.id", "viewer.isAdmin"]);
  const current = (await query.getOne()) as T & { viewer?: UserEntity };
  refreshRequestAccess();
  if (current && user) {
    user.isAdmin = current.viewer?.isAdmin ?? false;
    if (!current.viewer) return null;
    delete current.viewer;
  }
  return current;
}

export async function readProblemForAccess(
  problems: Repository<ProblemEntity>,
  id: number,
  user?: UserEntity
): Promise<ProblemEntity | null> {
  if (user)
    return await readWithViewer(problems.createQueryBuilder("problem").where("problem.id = :id", { id }), user, [
      "problem"
    ]);
  const problem = await problems.findOneBy({ id });
  refreshRequestAccess();
  return problem;
}
