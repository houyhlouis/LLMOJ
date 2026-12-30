// This file is generated automatically, do NOT modify it.

/// <reference path="../types.d.ts" />

import { createGetApi, createPostApi } from "@/api";

export const list = createPostApi<ApiTypes.ContestRequestDto, void>("contest/list", {});
export const detail = createPostApi<ApiTypes.ContestRequestDto, void>("contest/detail", {});
export const startVirtual = createPostApi<ApiTypes.StartVirtualRequestDto, ApiTypes.StartVirtualResponseDto>(
  "contest/startVirtual",
  {}
);
export const save = createPostApi<ApiTypes.ContestSaveRequestDto, void>("contest/save", {});
export const delete_ = createPostApi<ApiTypes.ContestRequestDto, void>("contest/delete", {});
export const saveProblem = createPostApi<ApiTypes.ContestRequestDto, void>("contest/saveProblem", {});
export const removeProblem = createPostApi<ApiTypes.ContestRequestDto, void>("contest/removeProblem", {});
export const problem = createPostApi<ApiTypes.ContestRequestDto, void>("contest/problem", {});
export const statement = createPostApi<ApiTypes.ContestRequestDto, void>("contest/statement", {});
export const archive = createPostApi<ApiTypes.ContestRequestDto, void>("contest/archive", {});
export const attachment = createPostApi<ApiTypes.ContestRequestDto, void>("contest/attachment", {});
export const removeAttachment = createPostApi<ApiTypes.ContestRequestDto, void>("contest/removeAttachment", {});
export const download = createPostApi<ApiTypes.ContestRequestDto, void>("contest/download", {});
export const submit = createPostApi<ApiTypes.ContestRequestDto, void, { proofOfWorkAction: "submit_problem" }>(
  "contest/submit",
  { proofOfWorkAction: "submit_problem" }
);
export const prepareUpload = createPostApi<
  ApiTypes.ContestRequestDto,
  void,
  { proofOfWorkAction: "prepare_submission_file_upload" }
>("contest/prepareUpload", { proofOfWorkAction: "prepare_submission_file_upload" });
export const submissions = createPostApi<ApiTypes.ContestRequestDto, void>("contest/submissions", {});
export const submission = createPostApi<ApiTypes.ContestRequestDto, void>("contest/submission", {});
export const ranklist = createPostApi<ApiTypes.ContestRequestDto, void>("contest/ranklist", {});
export const export_ = createPostApi<ApiTypes.ContestRequestDto, void>("contest/export", {});
export const rejudge = createPostApi<ApiTypes.ContestRequestDto, void>("contest/rejudge", {});
export const startRejudge = createPostApi<ApiTypes.StartRejudgeDto, void>("contest/startRejudge", {});
export const rejudgeBatches = createPostApi<ApiTypes.RejudgeContestDto, void>("contest/rejudgeBatches", {});
export const rejudgeBatch = createPostApi<ApiTypes.RejudgePageDto, void>("contest/rejudgeBatch", {});
export const resumeRejudge = createPostApi<ApiTypes.RejudgeBatchDto, void>("contest/resumeRejudge", {});
export const cancelRejudge = createPostApi<ApiTypes.RejudgeBatchDto, void>("contest/cancelRejudge", {});
export const rejudgeCandidate = createPostApi<ApiTypes.RejudgeCandidatePageDto, void>("contest/rejudgeCandidate", {});
export const applyRejudge = createPostApi<ApiTypes.ApplyRejudgeDto, void>("contest/applyRejudge", {});
export const discardRejudge = createPostApi<ApiTypes.RejudgeBatchDto, void>("contest/discardRejudge", {});
export const revertRejudge = createPostApi<ApiTypes.RejudgeBatchDto, void>("contest/revertRejudge", {});
export const clarifications = createPostApi<ApiTypes.ListClarificationsDto, void>("contest/clarifications", {});
export const ask = createPostApi<ApiTypes.AskClarificationDto, void>("contest/ask", {});
export const answerClarification = createPostApi<ApiTypes.AnswerClarificationDto, void>(
  "contest/answerClarification",
  {}
);
export const announce = createPostApi<ApiTypes.AnnounceDto, void>("contest/announce", {});
export const setClarificationHidden = createPostApi<ApiTypes.SetClarificationHiddenDto, void>(
  "contest/setClarificationHidden",
  {}
);
export const summary = createPostApi<ApiTypes.ContestRequestDto, void>("contest/summary", {});
export const saveSummary = createPostApi<ApiTypes.ContestRequestDto, void>("contest/saveSummary", {});
export const summaries = createPostApi<ApiTypes.ContestRequestDto, void>("contest/summaries", {});
