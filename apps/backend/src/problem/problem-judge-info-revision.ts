import { createHash } from "crypto";

import { canonicalJson } from "./canonical-json";
import type { ProblemType } from "./problem.entity";
import type { ProblemJudgeInfoEntity } from "./problem-judge-info.entity";
import type { ProblemFileEntity } from "./problem-file.entity";

/** The comparison and OpenAPI schema use the same declared field order. */
export enum JudgeInfoRevisionField {
  Type = "type",
  JudgeInfo = "judgeInfo",
  Submittable = "submittable",
  Files = "files"
}

export function judgeInfoRevision(
  type: ProblemType,
  settings: ProblemJudgeInfoEntity,
  files: ProblemFileEntity[]
): string {
  // UUIDs are immutable object identities. A same-name replacement must invalidate an open editor.
  const fileSet = files.map(file => [file.filename, file.uuid]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return [type, settings.judgeInfo, settings.submittable, fileSet]
    .map(value => createHash("sha256").update(canonicalJson(value)).digest("base64url"))
    .join(".");
}

export function changedJudgeInfoFields(expected: string, current: string): JudgeInfoRevisionField[] {
  const previous = expected.split(".");
  const next = current.split(".");
  const fields = Object.values(JudgeInfoRevisionField);
  return fields.filter((_field, i) => previous.length !== fields.length || previous[i] !== next[i]);
}
