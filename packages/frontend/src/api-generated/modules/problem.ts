// This file is generated automatically, do NOT modify it.

/// <reference path="../types.d.ts" />

import { createGetApi, createPostApi } from "@/api";

export const queryProblemSet = createPostApi<ApiTypes.QueryProblemSetRequestDto, ApiTypes.QueryProblemSetResponseDto>(
  "problem/queryProblemSet",
  {}
);
export const createProblem = createPostApi<
  ApiTypes.CreateProblemRequestDto,
  ApiTypes.CreateProblemResponseDto,
  { proofOfWorkAction: "create_problem" }
>("problem/createProblem", { proofOfWorkAction: "create_problem" });
export const updateStatement = createPostApi<
  ApiTypes.UpdateProblemStatementRequestDto,
  ApiTypes.UpdateProblemStatementResponseDto
>("problem/updateStatement", {});
export const getProblem = createPostApi<ApiTypes.GetProblemRequestDto, ApiTypes.GetProblemResponseDto>(
  "problem/getProblem",
  {}
);
export const setProblemPermissions = createPostApi<
  ApiTypes.SetProblemPermissionsRequestDto,
  ApiTypes.SetProblemPermissionsResponseDto
>("problem/setProblemPermissions", {});
export const setProblemDisplayId = createPostApi<
  ApiTypes.SetProblemDisplayIdRequestDto,
  ApiTypes.SetProblemDisplayIdResponseDto
>("problem/setProblemDisplayId", {});
export const setProblemPublic = createPostApi<
  ApiTypes.SetProblemPublicRequestDto,
  ApiTypes.SetProblemPublicResponseDto
>("problem/setProblemPublic", {});
export const importTestDataZip = createPostApi<
  ApiTypes.ImportTestDataZipRequestDto,
  ApiTypes.ImportTestDataZipResponseDto,
  { proofOfWorkAction: "add_problem_file" }
>("problem/importTestDataZip", { proofOfWorkAction: "add_problem_file" });
export const validateJudgeData = createPostApi<ApiTypes.ValidateJudgeDataDto, void>("problem/validateJudgeData", {});
export const inspectTestDataZip = createPostApi<ApiTypes.InspectTestDataZipDto, void>("problem/inspectTestDataZip", {});
export const applyTestDataZip = createPostApi<ApiTypes.ApplyTestDataZipDto, void>("problem/applyTestDataZip", {});
export const discardTestDataZip = createPostApi<ApiTypes.TestDataZipPlanDto, void>("problem/discardTestDataZip", {});
export const addProblemFile = createPostApi<ApiTypes.AddProblemFileRequestDto, ApiTypes.AddProblemFileResponseDto>(
  "problem/addProblemFile",
  {}
);
export const removeProblemFiles = createPostApi<
  ApiTypes.RemoveProblemFilesRequestDto,
  ApiTypes.RemoveProblemFilesResponseDto
>("problem/removeProblemFiles", {});
export const setTestDataKept = createPostApi<ApiTypes.SetTestDataKeptRequestDto, ApiTypes.SetTestDataKeptResponseDto>(
  "problem/setTestDataKept",
  {}
);
export const downloadProblemFiles = createPostApi<
  ApiTypes.DownloadProblemFilesRequestDto,
  ApiTypes.DownloadProblemFilesResponseDto
>("problem/downloadProblemFiles", {});
export const downloadProblemStatement = createPostApi<
  ApiTypes.DownloadProblemStatementRequestDto,
  ApiTypes.DownloadProblemStatementResponseDto
>("problem/downloadProblemStatement", {});
export const renameProblemFile = createPostApi<
  ApiTypes.RenameProblemFileRequestDto,
  ApiTypes.RenameProblemFileResponseDto
>("problem/renameProblemFile", {});
export const updateProblemJudgeInfo = createPostApi<
  ApiTypes.UpdateProblemJudgeInfoRequestDto,
  ApiTypes.UpdateProblemJudgeInfoResponseDto
>("problem/updateProblemJudgeInfo", {});
export const getAllProblemTags = createPostApi<
  ApiTypes.GetAllProblemTagsRequestDto,
  ApiTypes.GetAllProblemTagsResponseDto
>("problem/getAllProblemTags", {});
export const createProblemTag = createPostApi<
  ApiTypes.CreateProblemTagRequestDto,
  ApiTypes.CreateProblemTagResponseDto
>("problem/createProblemTag", {});
export const getProblemTagDetail = createPostApi<
  ApiTypes.GetProblemTagDetailRequestDto,
  ApiTypes.GetProblemTagDetailResponseDto
>("problem/getProblemTagDetail", {});
export const updateProblemTag = createPostApi<
  ApiTypes.UpdateProblemTagRequestDto,
  ApiTypes.UpdateProblemTagResponseDto
>("problem/updateProblemTag", {});
export const deleteProblemTag = createPostApi<
  ApiTypes.DeleteProblemTagRequestDto,
  ApiTypes.DeleteProblemTagResponseDto
>("problem/deleteProblemTag", {});
export const getAllProblemTagsOfAllLocales = createPostApi<void, ApiTypes.GetAllProblemTagsOfAllLocalesResponseDto>(
  "problem/getAllProblemTagsOfAllLocales",
  {}
);
export const getProblemDeletionSummary = createPostApi<
  ApiTypes.DeleteProblemRequestDto,
  ApiTypes.DeleteProblemResponseDto
>("problem/getProblemDeletionSummary", {});
export const archiveProblem = createPostApi<ApiTypes.DeleteProblemRequestDto, ApiTypes.DeleteProblemResponseDto>(
  "problem/archiveProblem",
  {}
);
export const restoreProblem = createPostApi<ApiTypes.DeleteProblemRequestDto, ApiTypes.DeleteProblemResponseDto>(
  "problem/restoreProblem",
  {}
);
export const deleteProblem = createPostApi<ApiTypes.DeleteProblemRequestDto, ApiTypes.DeleteProblemResponseDto>(
  "problem/deleteProblem",
  {}
);
export const changeProblemType = createPostApi<
  ApiTypes.ChangeProblemTypeRequestDto,
  ApiTypes.ChangeProblemTypeResponseDto
>("problem/changeProblemType", {});
export const prepare = createPostApi<ApiTypes.PrepareArchiveDto, void, { proofOfWorkAction: "add_problem_file" }>(
  "problem/archiveUpload/prepare",
  { proofOfWorkAction: "add_problem_file" }
);
export const part = createPostApi<ApiTypes.ArchivePartDto, void>("problem/archiveUpload/part", {});
export const status = createPostApi<ApiTypes.ArchiveSessionDto, void>("problem/archiveUpload/status", {});
export const complete = createPostApi<ApiTypes.ArchiveSessionDto, void>("problem/archiveUpload/complete", {});
export const cancel = createPostApi<ApiTypes.ArchiveSessionDto, void>("problem/archiveUpload/cancel", {});
export const export_ = createPostApi<ApiTypes.ExportPackageDto, void>("problem/exportPackage", {});
export const inspect = createPostApi<ApiTypes.InspectPackageDto, void>("problem/inspectPackage", {});
export const import_ = createPostApi<ApiTypes.ImportPackageDto, void>("problem/importPackage", {});
export const discard = createPostApi<ApiTypes.PackagePlanDto, void>("problem/discardPackage", {});
