import { ApiResponse, createGetApi, createPostApi } from "@/api";

export type RegistrationMode = "open" | "approval" | "closed";

export interface SiteSettings {
  registrationMode: RegistrationMode;
  configuredRegistrationMode: RegistrationMode;
  usesOverride: boolean;
}

export class InvalidSiteSettingsResponse extends Error {}

export class SiteSettingsRequestError extends Error {
  constructor(readonly result: ApiResponse<SiteSettings>) {
    super();
  }
}

export const isRegistrationMode = (value: unknown): value is RegistrationMode =>
  value === "open" || value === "approval" || value === "closed";

function settingsResponse(result: ApiResponse<SiteSettings>): SiteSettings {
  if (result.requestError) throw new SiteSettingsRequestError(result);
  const value = result.response;
  if (
    !value ||
    !isRegistrationMode(value.registrationMode) ||
    !isRegistrationMode(value.configuredRegistrationMode) ||
    typeof value.usesOverride !== "boolean"
  )
    throw new InvalidSiteSettingsResponse();
  return value;
}

const getSettings = createGetApi<void, SiteSettings>("site-management/getSettings");
const saveMode = createPostApi<{ registrationMode: RegistrationMode | null }, SiteSettings>(
  "site-management/updateRegistrationMode",
  {}
);

export const getSiteSettings = async (): Promise<SiteSettings> => settingsResponse(await getSettings());

export const updateRegistrationMode = async (registrationMode: RegistrationMode | null): Promise<SiteSettings> =>
  settingsResponse(await saveMode({ registrationMode }));

export interface AiPolicy {
  /** Names the settings that were read, so that nobody saves over what somebody else has changed since */
  revision?: string;
  paused: boolean;
  userDailyTokens: number;
  userDailyRequests: number;
  jobRequests: number;
  concurrentRequests: number;
}

/** The same ranges the server enforces; 0 means no limit except for simultaneous requests. */
export const AI_POLICY_RANGES: Readonly<
  Record<Exclude<keyof AiPolicy, "paused" | "revision">, readonly [number, number]>
> = {
  userDailyTokens: [0, 1e12],
  userDailyRequests: [0, 1e7],
  jobRequests: [0, 100000],
  concurrentRequests: [1, 256]
};

export class AiPolicyRequestError extends Error {
  constructor(readonly result: ApiResponse<AiPolicy>) {
    super();
  }
}

export function isAiPolicy(value: unknown): value is AiPolicy {
  if (!value || typeof value !== "object") return false;
  const policy = value as Record<string, unknown>;
  return (
    typeof policy.paused === "boolean" &&
    (policy.revision === undefined || typeof policy.revision === "string") &&
    Object.entries(AI_POLICY_RANGES).every(
      ([key, [min, max]]) =>
        Number.isSafeInteger(policy[key]) && (policy[key] as number) >= min && (policy[key] as number) <= max
    )
  );
}

function aiPolicyResponse(result: ApiResponse<AiPolicy>): AiPolicy {
  if (result.requestError) throw new AiPolicyRequestError(result);
  if (!isAiPolicy(result.response)) throw new InvalidSiteSettingsResponse();
  return result.response;
}

const getPolicy = createGetApi<void, AiPolicy>("site-management/getAiPolicy");
const savePolicy = createPostApi<AiPolicy, AiPolicy>("site-management/updateAiPolicy", {});

export const getAiPolicy = async (): Promise<AiPolicy> => aiPolicyResponse(await getPolicy());

export const updateAiPolicy = async (policy: AiPolicy): Promise<AiPolicy> => aiPolicyResponse(await savePolicy(policy));

/** Kinds of AI work that are opened one after the other */
export const AI_WORK = ["import", "tutorial", "data", "solve", "protocol"] as const;
export type AiWork = (typeof AI_WORK)[number];
export const AI_SHARES = [0, 5, 25, 50, 100] as const;
export interface AiChoice {
  engine: "legacy" | "graph";
  agent: boolean;
}
export interface AiRolloutRule {
  work: AiWork;
  /** Without its own rule, the site's configuration decides */
  enabled: boolean;
  administrators: AiChoice | null;
  accountIds: number[];
  listed: AiChoice | null;
  share: (typeof AI_SHARES)[number];
  sample: AiChoice;
  /** Data that a job makes is never in use before somebody approves it */
  review: boolean;
}
export type AiStopReason =
  "manual" | "incorrectActivation" | "publicationCheck" | "errors" | "cost" | "time" | "submissions";
export interface AiRolloutUpdate {
  revision: string;
  paused: boolean;
  stopAgent: boolean;
  stopGraph: boolean;
  rules: AiRolloutRule[];
}
export interface AiRollout extends AiRolloutUpdate {
  stops: { target: "agent" | "graph"; at: string; reason: AiStopReason }[];
  signals: {
    target: "agent" | "graph";
    reason: AiStopReason;
    count: number;
    total: number;
    minimum: number;
    percent: number;
    windowSeconds: number;
    /** Failures of providers and accounts: they never stop anything for the others */
    excluded?: number;
    /** How many accounts are affected, at most as many as it takes */
    accounts?: number;
    minimumAccounts?: number;
  }[];
  limits: {
    engine: "legacy" | "graph";
    agent: boolean;
    /** No limit of the site's own */
    turns: number | null;
    toolCalls: number | null;
    context: number | null;
    workspaceBytes: number;
    verification: string;
    jobSeconds: number | null;
    artifactDays: number;
    traceDays: number;
    execution: string;
    providerRetention: string;
    jobRequests: number;
    tasks: {
      task: string;
      turns: number;
      toolCalls: number;
      wallSeconds: number;
      tokens: number;
      outputTokens: number;
      cost: number | null;
    }[];
  };
}

export class AiRolloutRequestError extends Error {
  constructor(readonly result: ApiResponse<AiRollout>) {
    super();
  }
}

const isChoice = (value: AiChoice) => ["legacy", "graph"].includes(value?.engine) && typeof value.agent === "boolean";

/** Settings this page doesn't fully understand are neither shown nor sent back changed */
export function isAiRollout(value: unknown): value is AiRollout {
  const rollout = value as AiRollout;
  return (
    !!rollout &&
    typeof rollout.revision === "string" &&
    [rollout.paused, rollout.stopAgent, rollout.stopGraph].every(flag => typeof flag === "boolean") &&
    [rollout.stops, rollout.signals, rollout.limits?.tasks].every(Array.isArray) &&
    Array.isArray(rollout.rules) &&
    rollout.rules.length === AI_WORK.length &&
    AI_WORK.every(work => rollout.rules.filter(rule => rule.work === work).length === 1) &&
    rollout.rules.every(
      ({ enabled, administrators, accountIds, listed, share, sample, review }) =>
        typeof enabled === "boolean" &&
        typeof review === "boolean" &&
        Array.isArray(accountIds) &&
        AI_SHARES.includes(share) &&
        isChoice(sample) &&
        [administrators, listed].every(choice => choice === null || isChoice(choice))
    )
  );
}

function aiRolloutResponse(result: ApiResponse<AiRollout>): AiRollout {
  if (result.requestError) throw new AiRolloutRequestError(result);
  if (!isAiRollout(result.response)) throw new InvalidSiteSettingsResponse();
  return result.response;
}

const getRollout = createGetApi<void, AiRollout>("site-management/getAiRollout");
const saveRollout = createPostApi<AiRolloutUpdate, AiRollout>("site-management/updateAiRollout", {});
const reportIncident = createPostApi<{ revision: string; reason: AiStopReason }, AiRollout>(
  "site-management/reportAiIncident",
  {}
);

export const getAiRollout = async (signal?: AbortSignal): Promise<AiRollout> =>
  aiRolloutResponse(await getRollout(undefined, { signal }));

export const updateAiRollout = async (update: AiRolloutUpdate): Promise<AiRollout> =>
  aiRolloutResponse(await saveRollout(update));

/** Stops new work of both kinds at once */
export const reportAiIncident = async (revision: string, reason: AiStopReason): Promise<AiRollout> =>
  aiRolloutResponse(await reportIncident({ revision, reason }));

export interface JudgePolicy {
  contestReservedThreads: number;
  agingMinutes: number;
}

/** The same ranges the server enforces. */
export const JUDGE_POLICY_RANGES: Readonly<Record<keyof JudgePolicy, readonly [number, number]>> = {
  contestReservedThreads: [0, 64],
  agingMinutes: [0, 10080]
};

export class JudgePolicyRequestError extends Error {
  constructor(readonly result: ApiResponse<JudgePolicy>) {
    super();
  }
}

export function isJudgePolicy(value: unknown): value is JudgePolicy {
  if (!value || typeof value !== "object") return false;
  const policy = value as Record<string, unknown>;
  return Object.entries(JUDGE_POLICY_RANGES).every(
    ([key, [min, max]]) =>
      Number.isSafeInteger(policy[key]) && (policy[key] as number) >= min && (policy[key] as number) <= max
  );
}

function judgePolicyResponse(result: ApiResponse<JudgePolicy>): JudgePolicy {
  if (result.requestError) throw new JudgePolicyRequestError(result);
  if (!isJudgePolicy(result.response)) throw new InvalidSiteSettingsResponse();
  return result.response;
}

const getJudging = createGetApi<void, JudgePolicy>("site-management/getJudgePolicy");
const saveJudging = createPostApi<JudgePolicy, JudgePolicy>("site-management/updateJudgePolicy", {});

export const getJudgePolicy = async (): Promise<JudgePolicy> => judgePolicyResponse(await getJudging());

export const updateJudgePolicy = async (policy: JudgePolicy): Promise<JudgePolicy> =>
  judgePolicyResponse(await saveJudging(policy));

export const AI_ENDPOINT_TYPES = ["chat", "responses", "anthropic", "tavily", "mcp"] as const;
export type AiEndpointType = (typeof AI_ENDPOINT_TYPES)[number];

export interface AiApprovedEndpoint {
  name: string;
  type: AiEndpointType;
  baseUrl: string;
}

export interface AiEndpointPolicy {
  customEndpoints: "public" | "approved";
  endpoints: AiApprovedEndpoint[];
}

/** An address accounts saved in their AI configurations (see the backend's AiService.endpointUsage). */
export interface AiEndpointUsage {
  kind: "model" | "search";
  type: string;
  baseUrl: string;
  accounts: number;
  administratorAccounts: number;
  destination: "public" | "private" | "unresolved";
  status: "approved" | "public" | "private" | "not_approved";
}

export class AiEndpointPolicyRequestError extends Error {
  constructor(readonly result: ApiResponse<AiEndpointPolicy>) {
    super();
  }
}

export function isAiEndpointPolicy(value: unknown): value is AiEndpointPolicy {
  if (!value || typeof value !== "object") return false;
  const policy = value as Record<string, unknown>;
  return (
    (policy.customEndpoints === "public" || policy.customEndpoints === "approved") &&
    Array.isArray(policy.endpoints) &&
    policy.endpoints.every(
      endpoint =>
        endpoint &&
        typeof endpoint.name === "string" &&
        typeof endpoint.baseUrl === "string" &&
        (AI_ENDPOINT_TYPES as readonly unknown[]).includes(endpoint.type)
    )
  );
}

function aiEndpointPolicyResponse(result: ApiResponse<AiEndpointPolicy>): AiEndpointPolicy {
  if (result.requestError) throw new AiEndpointPolicyRequestError(result);
  if (!isAiEndpointPolicy(result.response)) throw new InvalidSiteSettingsResponse();
  return result.response;
}

const getEndpoints = createGetApi<void, AiEndpointPolicy>("site-management/getAiEndpointPolicy");
const saveEndpoints = createPostApi<AiEndpointPolicy, AiEndpointPolicy>("site-management/updateAiEndpointPolicy", {});

export const getAiEndpointPolicy = async (): Promise<AiEndpointPolicy> =>
  aiEndpointPolicyResponse(await getEndpoints());

export const updateAiEndpointPolicy = async (policy: AiEndpointPolicy): Promise<AiEndpointPolicy> =>
  aiEndpointPolicyResponse(await saveEndpoints(policy));

const listUsage = createPostApi<void, { endpoints?: AiEndpointUsage[]; error?: string }>("ai/listEndpointUsage", {});

export class AiEndpointUsageError extends Error {
  constructor(readonly result: ApiResponse<{ endpoints?: AiEndpointUsage[]; error?: string }>) {
    super();
  }
}

/** The addresses accounts saved in their AI configurations (site administrators only). */
export async function listAiEndpointUsage(): Promise<AiEndpointUsage[]> {
  const result = await listUsage();
  if (result.requestError || result.response?.error) throw new AiEndpointUsageError(result);
  if (!Array.isArray(result.response?.endpoints)) throw new InvalidSiteSettingsResponse();
  return result.response.endpoints;
}

export interface TestDataRetentionPolicy {
  contestDays: number;
  resultDays: number;
}

/** The same ranges the server enforces. */
export const TEST_DATA_RETENTION_RANGES: Readonly<Record<keyof TestDataRetentionPolicy, readonly [number, number]>> = {
  contestDays: [0, 3650],
  resultDays: [0, 3650]
};

export type TestDataRetentionReport = ApiTypes.TestDataRetentionReportDto;

export class TestDataRetentionRequestError extends Error {
  constructor(readonly result: ApiResponse<unknown>) {
    super();
  }
}

export function isTestDataRetentionPolicy(value: unknown): value is TestDataRetentionPolicy {
  if (!value || typeof value !== "object") return false;
  const policy = value as Record<string, unknown>;
  return Object.entries(TEST_DATA_RETENTION_RANGES).every(
    ([key, [min, max]]) =>
      Number.isSafeInteger(policy[key]) && (policy[key] as number) >= min && (policy[key] as number) <= max
  );
}

const getRetention = createGetApi<void, TestDataRetentionReport>("site-management/getTestDataRetention");
const saveRetention = createPostApi<TestDataRetentionPolicy, TestDataRetentionPolicy>(
  "site-management/updateTestDataRetention",
  {}
);

export async function getTestDataRetention(): Promise<TestDataRetentionReport> {
  const result = await getRetention();
  if (result.requestError) throw new TestDataRetentionRequestError(result);
  const report = result.response;
  if (!report || !isTestDataRetentionPolicy(report.policy) || !Array.isArray(report.files))
    throw new InvalidSiteSettingsResponse();
  return report;
}

export async function updateTestDataRetention(policy: TestDataRetentionPolicy): Promise<TestDataRetentionPolicy> {
  const result = await saveRetention(policy);
  if (result.requestError) throw new TestDataRetentionRequestError(result);
  if (!isTestDataRetentionPolicy(result.response)) throw new InvalidSiteSettingsResponse();
  return result.response;
}

/* The diagnostic bundle: what an administrator sends to whoever supports the site (see the Runbook) */

export type DiagnosticSelection = ApiTypes.DiagnosticBundleRequestDto;

/** The most submissions, and AI jobs, one bundle describes (the server's limit) */
export const DIAGNOSTIC_SELECTION_LIMIT = 50;

export class DiagnosticBundleRequestError extends Error {
  constructor(readonly result: ApiResponse<unknown>) {
    super();
  }
}

type DiagnosticBundle = ApiTypes.DiagnosticBundleResponseDto;
const bundleVersion: DiagnosticBundle["bundle"]["bundleVersion"] = 2;

const diagnosticBundle = createPostApi<DiagnosticSelection, DiagnosticBundle>("site-management/diagnosticBundle", {});

/** The bundle as the server made it. Only a bundle of the version this page knows is accepted. */
export async function getDiagnosticBundle(selection: DiagnosticSelection): Promise<DiagnosticBundle> {
  const result = await diagnosticBundle(selection);
  if (result.requestError) throw new DiagnosticBundleRequestError(result);
  const bundle = result.response;
  if (
    bundle?.bundle?.bundleVersion !== bundleVersion ||
    typeof bundle.bundle.generatedAt !== "string" ||
    !Number.isFinite(Date.parse(bundle.bundle.generatedAt)) ||
    !Array.isArray(bundle.sections) ||
    !bundle.ai ||
    !bundle.deployment
  )
    throw new InvalidSiteSettingsResponse();
  return bundle;
}

const splitIds = (text: string) => text.split(/[\s,，;；]+/).filter(Boolean);

/** Submission IDs typed into a field, separated by spaces, commas or lines, each once; null if one isn't an ID */
export function parseSubmissionIds(text: string): number[] | null {
  const ids: number[] = [];
  for (const part of splitIds(text)) {
    if (!/^\d{1,10}$/.test(part)) return null;
    const id = Number(part);
    if (id < 1 || id > 2147483647) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** AI job IDs (UUIDs) typed into a field, each once; null if one isn't an AI job ID */
export function parseAiJobIds(text: string): string[] | null {
  const ids: string[] = [];
  for (const part of splitIds(text)) {
    const id = part.toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}
