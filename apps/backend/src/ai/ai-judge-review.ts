import { standardSectionId, standardSections } from "@libreoj/judge-protocol";

import type { AiJudgeReviewDto, StartAiJobDto } from "./ai.dto";
import { AiError } from "./ai.types";
import { linkedInterface, multipleAnswers, sourceScoringStyle } from "./ai-judge-detection";
import type { ImportedStatement, StructuredImport } from "./ai-import-extraction";
import { resolveAiImportType } from "./ai-import-type";
import { hasFloatingOutputTolerance } from "./ai-reference";
import { statementDigest } from "./url-import/statement";
import type { UrlMaterial } from "./url-import/types";
import { ProblemContentSectionType as Kind } from "../problem/problem-content.interface";

export function statementText(contents: ImportedStatement["localizedContents"]) {
  return contents.flatMap(l => l.contentSections.filter(s => s.type === Kind.Text).map(s => s.text)).join("\n");
}

/** Edits are applied to a copy of the authenticated, unmodified URL read on every estimate and confirmation. */
export function reviewedUrl(material: UrlMaterial, edit?: AiJudgeReviewDto): UrlMaterial {
  if (!edit) return material;
  if (edit.sourceDigest !== material.statementDigest) throw new AiError("AI_SCOPE_CHANGED");
  const result = structuredClone(material);
  const { statement } = result;
  const review = (result.review = { ...result.review, sourceDigest: material.statementDigest });
  if (edit.type && edit.type !== statement.problemType) {
    if (!review.missing?.includes("type") || review.linked) throw new AiError("AI_PROBLEM_TYPE_MISMATCH");
    statement.problemType = edit.type;
    if (edit.type !== "Traditional") delete statement.judgeInfo.fileIo;
  }
  if (statement.problemType === "Communication")
    statement.communicationMode = edit.mode || statement.communicationMode || "run-twice";
  if (edit.timeLimit !== undefined) statement.judgeInfo.timeLimit = edit.timeLimit;
  if (edit.memoryLimit !== undefined) statement.judgeInfo.memoryLimit = edit.memoryLimit;
  for (const id of ["input", "output"] as const) {
    const value = edit[id];
    if (value === undefined) continue;
    if (!value.trim() || !review.missing?.includes(id) || value.includes("\0"))
      throw new AiError("INVALID_AI_STATEMENT");
    const content = statement.localizedContents[0];
    const position = content.contentSections.findIndex(
      s => s.type === Kind.Sample || standardSectionId(s.sectionTitle) === "limitsAndHints"
    );
    content.contentSections.splice(position < 0 ? content.contentSections.length : position, 0, {
      sectionTitle: standardSections.find(s => s.id === id).heading[content.locale],
      type: Kind.Text,
      text: value.trim()
    });
  }
  result.statementDigest = statementDigest(statement);
  return result;
}

export function judgePreview(input: StartAiJobDto & StructuredImport, proposal?: ImportedStatement) {
  const url = input.urlMaterial,
    edit = input.judgeReview;
  const review = url?.review;
  const text = proposal ? statementText(proposal.localizedContents) : input.markdown || "";
  const type = proposal?.problemType ?? resolveAiImportType(text, undefined, input.problemType);
  const linked = type === "Interaction" ? linkedInterface(text) : null;
  const floating = proposal
    ? hasFloatingOutputTolerance(proposal.localizedContents)
    : /(?:absolute|relative)\s+error|绝对误差|相对误差/i.test(text);
  const constructive = multipleAnswers(text);
  const comparison =
    type !== "Traditional" ? "protocol" : constructive ? "constructive" : floating ? "tolerance" : "auto";
  const requested = edit?.checker ?? "auto";
  const gaps: string[] = [];
  const ready = edit?.confirmed === true;
  const paid = input.workflow !== "draft_only";
  if (
    !url &&
    edit &&
    ["sourceDigest", "type", "mode", "input", "output", "timeLimit", "memoryLimit"].some(k => edit[k] !== undefined)
  )
    throw new AiError("INVALID_IMPORT_MATERIAL");
  const explicit =
    edit &&
    (edit.timeLimit ||
      edit.memoryLimit ||
      edit.type ||
      edit.mode ||
      edit.input ||
      edit.output ||
      (edit.scoring && edit.scoring !== "source") ||
      (edit.checker && edit.checker !== "auto"));
  if (paid) {
    if (explicit && !ready) gaps.push("AI_JUDGE_CONFIRMATION_REQUIRED");
    if (review?.attachments?.length && !ready) gaps.push("AI_ATTACHMENT_CONFIRMATION_REQUIRED");
    if (review?.limits?.length && (!ready || !edit.timeLimit || !edit.memoryLimit))
      gaps.push("AI_LIMIT_MAPPING_REQUIRED");
    if (review?.missing?.includes("type") && (!ready || !edit.type)) gaps.push("AI_IMPORT_TYPE_REVIEW_REQUIRED");
    if (
      type === "Traditional" &&
      review?.missing?.some(name => (name === "input" || name === "output") && !edit?.[name]?.trim())
    )
      gaps.push("AI_MISSING_IO_REQUIRED");
    if (
      type !== "Traditional" &&
      /shared[_ -]?memory|共享内存|concurrent(?:ly)? (?:roles|processes)|同时运行两个进程/i.test(text)
    )
      gaps.push("AI_PROTOCOL_HELPER_UNSUPPORTED");
    if (linked === "linked") gaps.push("AI_LINKED_INTERFACE_REVIEW_REQUIRED");
    if (
      requested !== "auto" &&
      (type !== "Traditional" ||
        requested === "existing" ||
        (requested === "exact" && (floating || constructive)) ||
        (requested === "tolerance" && (!floating || constructive)))
    )
      gaps.push("AI_CHECKER_CONFLICT");
    if (
      edit?.samples === "fixture" &&
      (!ready ||
        type === "Traditional" ||
        review?.samples === "dialogue" ||
        (!edit.fixture?.trim() && !proposal?.samples.length))
    )
      gaps.push("AI_FIXTURE_APPROVAL_REQUIRED");
  }
  return {
    type,
    comparison,
    scoring: sourceScoringStyle(text) ?? "source",
    adapter:
      linked ??
      (type === "Interaction"
        ? "stdio"
        : type === "Communication"
          ? proposal?.communicationMode || input.communicationMode || "unresolved"
          : "checker"),
    samples:
      review?.samples ?? (type === "Traditional" ? "examples" : proposal?.samples?.length ? "unclassified" : "absent"),
    gaps
  };
}

export function approvedFixtures(edit: AiJudgeReviewDto | undefined, statement: Pick<ImportedStatement, "samples">) {
  if (!edit?.confirmed || edit.samples !== "fixture") return [];
  if (edit.fixture?.trim()) {
    if (edit.fixture.includes("\0") || Buffer.byteLength(edit.fixture) > 1048576)
      throw new AiError("INVALID_AI_SAMPLE");
    return [{ input: edit.fixture }];
  }
  return statement.samples.map(sample => ({ input: sample.inputData }));
}
