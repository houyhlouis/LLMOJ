import { createHash } from "crypto";

import { BadRequestException } from "@nestjs/common";

import type { EntityManager } from "typeorm";

import { canonicalJson } from "./canonical-json";

import { normalizeProblemSource } from "./problem-source";
import { ProblemStatementRevisionEntity } from "./problem-statement-revision.entity";

import type { ProblemStatementSnapshotDto, UpdateProblemStatementRequestDto } from "./dto";

import { Locale } from "../common/locale.type";

export type Statement = Omit<ProblemStatementSnapshotDto, "revision">;
export type StatementEdit = Omit<UpdateProblemStatementRequestDto, "problemId">;

export function statementData(
  value: Omit<Statement, "difficulty" | "originalProblem"> & Partial<Statement>
): Statement {
  return {
    localizedContents: value.localizedContents,
    samples: value.samples,
    problemTagIds: [...new Set(value.problemTagIds)].sort((a, b) => a - b),
    difficulty: value.difficulty ?? null,
    originalProblem: normalizeProblemSource(value.originalProblem)
  };
}

export function statementDigest(value: Statement) {
  return createHash("sha256")
    .update(canonicalJson(statementData(value)))
    .digest("hex");
}

export function statementSnapshot(
  value: Statement,
  revision?: ProblemStatementRevisionEntity
): ProblemStatementSnapshotDto {
  const data = statementData(value);
  // Always hash the read image. A legacy or out-of-band edit can leave a missing or stale digest.
  return { ...data, revision: `${String(revision?.revision ?? 0)}.${statementDigest(data)}` };
}

/** Caller holds the problem row lock or has just inserted it. */
export async function advanceStatement(
  manager: EntityManager,
  problemId: number,
  data: Statement,
  previous?: ProblemStatementRevisionEntity
) {
  // Passing an entity to insert can evaluate its lazy problem relation outside this transaction.
  const row = {
    problemId,
    revision: (BigInt(previous?.revision ?? 0) + BigInt(1)).toString(),
    digest: statementDigest(data),
    updatedAt: new Date()
  };
  if (previous) await manager.update(ProblemStatementRevisionEntity, problemId, row);
  else await manager.insert(ProblemStatementRevisionEntity, row);
  return { ...data, revision: `${row.revision}.${row.digest}` };
}

export function validateStatement(data: Statement) {
  const { localizedContents, samples } = data;
  if (!localizedContents.some(content => typeof content.title === "string" && content.title.trim()))
    throw new BadRequestException("A problem title is required in at least one language.");
  if (
    new Set(localizedContents.map(x => x.locale)).size !== localizedContents.length ||
    localizedContents.some(x => !Object.values(Locale).includes(x.locale))
  )
    throw new BadRequestException("Invalid or duplicate language.");
  if (data.problemTagIds.length > 20) throw new BadRequestException("At most 20 tags are allowed.");
  for (const { contentSections } of localizedContents)
    for (const section of contentSections)
      if (
        section.type === "Sample" &&
        (!Number.isInteger(section.sampleId) || section.sampleId < 0 || section.sampleId >= samples.length)
      )
        throw new BadRequestException("A sample section must reference an existing sample.");
}

// Retained explanations follow a uniquely recognizable sample. If a deletion or
// ambiguous move would reassign one, the editor must send those sections too.
function retainedLinks(before: Statement["samples"], after: Statement["samples"]) {
  const key = (sample: Statement["samples"][number]) => JSON.stringify([sample.inputData, sample.outputData]);
  const old = before.map(key);
  const next = after.map(key);
  const positions = (keys: string[]) => {
    const result = new Map<string, number>();
    keys.forEach((value, index) => result.set(value, result.has(value) ? -1 : index));
    return result;
  };
  const from = positions(old);
  const to = positions(next);
  return (index: number) => {
    const value = old[index];
    if (value != null && value === next[index]) return index;
    if (from.get(value) === index && to.get(value) >= 0) return to.get(value);
    if (old.length === next.length && !to.has(value) && !from.has(next[index])) return index;
    throw new BadRequestException("Update the affected sample links in all languages in the same save.");
  };
}

export function mergeStatement(before: Statement, edit: StatementEdit): Statement {
  const supplied = new Map(edit.localizedContents.map(content => [content.locale, content]));
  const removed = new Set(edit.removedLocales);
  if (
    !supplied.size ||
    supplied.size !== edit.localizedContents.length ||
    removed.size !== (edit.removedLocales?.length ?? 0) ||
    [...removed].some(locale => supplied.has(locale) || !Object.values(Locale).includes(locale))
  )
    throw new BadRequestException("Each language must be supplied or removed at most once.");
  const samples = edit.samples ?? before.samples;
  const previous = new Map(before.localizedContents.map(content => [content.locale, content]));
  const order = [...new Set([...supplied.keys(), ...previous.keys()])].filter(locale => !removed.has(locale));
  const link = edit.samples ? retainedLinks(before.samples, samples) : (index: number) => index;
  const localizedContents = order.map(locale => {
    const old = previous.get(locale);
    const patch = supplied.get(locale);
    return {
      locale,
      title: patch?.title ?? old?.title ?? "",
      contentSections:
        patch?.contentSections ??
        (old?.contentSections ?? []).map(section =>
          section.type === "Sample" ? { ...section, sampleId: link(section.sampleId) } : section
        )
    };
  });
  const data = statementData({
    localizedContents,
    samples,
    problemTagIds: edit.problemTagIds ?? before.problemTagIds,
    difficulty: edit.difficulty === undefined ? before.difficulty : edit.difficulty,
    originalProblem: edit.originalProblem === undefined ? before.originalProblem : edit.originalProblem
  });
  validateStatement(data);
  return data;
}
