import { aiText } from "./api";

/**
 * What became of the test data that a job made. Only "active" data judges submissions; what an approval once decided can
 * have been replaced since. Older servers don't tell.
 */
export interface AiPublication {
  state: "none" | "pending" | "active" | "stale" | "superseded" | "discarded" | "expired" | "unknown";
  /** How many of the job's test cases judge submissions now. Null: unknown. */
  activated: number | null;
}

/** Nothing for a job without test data */
export const publicationText = (publication?: AiPublication) =>
  ({
    pending: aiText("等待确认，尚未用于评测", "awaiting approval, not used for judging yet"),
    active: aiText("当前用于评测", "used for judging now"),
    stale: aiText("题目已修改，这组数据没有启用", "not used: the problem changed in the meantime"),
    superseded: aiText("已被其他数据替换", "replaced by other data since"),
    discarded: aiText("已放弃", "discarded"),
    expired: aiText("等待确认超时，已删除", "not approved in time, and deleted"),
    unknown: aiText("无法确定是否用于评测", "it's unknown whether it is used for judging")
  })[publication?.state as string] || "";
