// This file is generated automatically, do NOT modify it.

/// <reference path="../types.d.ts" />

import { createGetApi, createPostApi } from "@/api";

export const estimate = createPostApi<ApiTypes.AiEstimateV2Dto, ApiTypes.AiEstimateResultV2Dto>("ai/v2/estimate", {});
export const start = createPostApi<ApiTypes.AiStartV2Dto, ApiTypes.AiAdmittedV2Dto>("ai/v2/jobs", {});
