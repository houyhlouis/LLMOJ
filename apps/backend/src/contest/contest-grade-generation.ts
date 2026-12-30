import { randomUUID } from "crypto";

import { NotFoundException } from "@nestjs/common";

import { DataSource, EntityManager } from "typeorm";

import { ContestGradeGenerationEntity as Generation } from "./contest-publication.entity";

// Register before opening the read snapshot. The exclusive parent lock drains
// earlier writers, even if there was no generation for them to invalidate.
export async function observeGrades(db: DataSource, contestId: number) {
  return await db.transaction("READ COMMITTED", async manager => {
    const contest = await manager.query("SELECT id FROM contest WHERE id=? FOR UPDATE", [contestId]);
    if (!contest.length) throw new NotFoundException();
    const current = await manager.findOneBy(Generation, { contestId });
    if (current) return current.token;
    const token = randomUUID();
    await manager.insert(Generation, { contestId, token });
    return token;
  });
}

// Admissions, slot edits, virtual starts and decisions already hold the parent.
// Other grade writers take a shared lock through commit. There is no counter
// serializing ordinary writers. Only the first change removes a live token.
export async function invalidateGrades(manager: EntityManager, contestId: number, parentLocked = false) {
  if (!manager.connection?.hasMetadata(Generation)) return;
  if (!parentLocked) await manager.query("SELECT id FROM contest WHERE id=? LOCK IN SHARE MODE", [contestId]);
  await manager.query("DELETE FROM contest_grade_generation WHERE contestId=?", [contestId]);
}

// The caller holds the exclusive contest lock until the decision commits.
export async function gradesUnchanged(manager: EntityManager, contestId: number, token: string) {
  const [row] = await manager.query("SELECT token FROM contest_grade_generation WHERE contestId=? FOR UPDATE", [
    contestId
  ]);
  return !!token && row?.token === token;
}
