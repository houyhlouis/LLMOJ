// This file is generated automatically, do NOT modify it.

/// <reference path="../types.d.ts" />

import { createGetApi, createPostApi } from "@/api";

export const status = createPostApi<void, ApiTypes.CapacityStatus>("capacity/status", {});
export const hint = createPostApi<ApiTypes.CapacityHintRequest, ApiTypes.CapacityHint>("capacity/hint", {});
