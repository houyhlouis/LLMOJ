import { createPostApi } from "@/api";
import { callApiWithFileUpload } from "@/utils/callApiWithFileUpload";
import type { JudgeDataReport } from "@/components/JudgeDataReport";

export interface ArchiveUploadSession {
  uuid: string;
  size: number;
  partSize: number;
  partCount: number;
  expiresAt?: string;
}

export interface TestDataZipPlan {
  id: string;
  expiresAt: string;
  report: JudgeDataReport;
}

/** A refusal from the server (`code` is its error code) or a failed request (`code` "REQUEST_FAILED"). */
export class ProblemActionError extends Error {
  constructor(
    readonly code: string,
    readonly response: any
  ) {
    super(code);
  }
}

const apis = new Map<string, ReturnType<typeof createPostApi>>();

export async function callProblemAction(action: string, body: unknown): Promise<any> {
  if (!apis.has(action))
    apis.set(
      action,
      createPostApi<any, any>(
        `problem/${action}`,
        action === "archiveUpload/prepare" ? { proofOfWorkAction: "add_problem_file" } : {}
      )
    );
  const { requestError, requestErrorCode, response } = await (apis.get(action) as any)(body);
  if (requestError) throw new ProblemActionError(requestErrorCode || "REQUEST_FAILED", { requestError });
  if (response?.error) throw new ProblemActionError(response.error, response);
  return response;
}

function checkSession(session: ArchiveUploadSession, size: number) {
  if (
    !session ||
    session.size !== size ||
    !Number.isSafeInteger(session.partSize) ||
    session.partSize <= 0 ||
    session.partCount !== (size > session.partSize ? Math.ceil(size / session.partSize) : 0)
  )
    throw new Error("Invalid upload session");
}

/**
 * Uploads a test data ZIP in an upload session and seals it. Pass the session of an interrupted upload as `previous`
 * to continue after the parts the server already has. A cancelled upload ends its session; a failed one keeps it, so
 * that a retry resumes.
 */
export async function uploadTestDataArchive({
  problemId,
  purpose,
  file,
  previous,
  signal,
  onSession,
  onProgress
}: {
  /** The problem a test data archive is for; none for a problem package (`purpose: "package"`). */
  problemId?: number;
  purpose?: "package";
  file: File;
  previous?: ArchiveUploadSession;
  signal?: AbortSignal;
  onSession?: (session: ArchiveUploadSession) => void;
  onProgress?: (progress: number) => void;
}): Promise<string> {
  // A package's session belongs to its uploader only: its calls name no problem
  const owner = problemId != null ? { problemId } : {};
  const cancelled = () => {
    if (signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");
  };
  let session = previous?.size === file.size && previous.partCount ? previous : null;
  let prepared: any = null;
  let uploaded = new Set<number>();
  if (session) {
    try {
      const status = await callProblemAction("archiveUpload/status", { ...owner, uuid: session.uuid });
      if (status.state === "sealed") return session.uuid;
      if (status.state !== "uploading") session = null;
      else uploaded = new Set(status.uploadedParts || []);
    } catch {
      session = null;
    }
  }
  try {
    cancelled();
    if (!session) {
      prepared = await callProblemAction("archiveUpload/prepare", {
        ...owner,
        ...(purpose ? { purpose } : {}),
        size: file.size
      });
      session = prepared.uploadSession;
      checkSession(session, file.size);
      onSession?.(session);
    }
    const count = session.partCount || 1;
    for (let index = 0; index < count; index++) {
      cancelled();
      const offset = index * session.partSize;
      const part = session.partCount ? file.slice(offset, Math.min(file.size, offset + session.partSize)) : file;
      if (session.partCount && uploaded.has(index + 1)) {
        onProgress?.(Math.min(file.size, offset + part.size) / file.size);
        continue;
      }
      const current = session;
      // eslint-disable-next-line no-await-in-loop -- One part at a time bounds memory and allows resuming.
      const result = await callApiWithFileUpload<any, any>({
        file: part,
        request: {},
        signal,
        prepareUploadApi: async () => ({
          response: current.partCount
            ? await callProblemAction("archiveUpload/part", { ...owner, uuid: current.uuid, part: index + 1 })
            : prepared
        }),
        api: async () => ({ response: { uploaded: true } }),
        onProgress: progress => {
          if (progress.status === "Uploading")
            onProgress?.(file.size ? (offset + part.size * progress.progress) / file.size : 1);
        }
      });
      if (result.uploadCancelled) throw new DOMException("Upload cancelled", "AbortError");
      if (result.uploadError || result.requestError || !result.response?.uploaded) throw new Error("Upload failed");
    }
    cancelled();
    await callProblemAction("archiveUpload/complete", { ...owner, uuid: session.uuid });
    onProgress?.(1);
    return session.uuid;
  } catch (e) {
    if (session && (e as Error)?.name === "AbortError")
      await callProblemAction("archiveUpload/cancel", { ...owner, uuid: session.uuid }).catch(() => null);
    throw e;
  }
}

export async function inspectTestDataZip(
  problemId: number,
  uploadSessionId: string,
  replaceExisting: boolean
): Promise<TestDataZipPlan> {
  return (await callProblemAction("inspectTestDataZip", { problemId, uploadSessionId, replaceExisting })).plan;
}

export async function applyTestDataZip(
  problemId: number,
  plan: TestDataZipPlan,
  choices: { input: string; output: string }[]
): Promise<any> {
  return await callProblemAction("applyTestDataZip", {
    problemId,
    planId: plan.id,
    digest: plan.report.digest,
    choices
  });
}

export async function discardTestDataZip(problemId: number, planId: string): Promise<void> {
  await callProblemAction("discardTestDataZip", { problemId, planId }).catch(() => null);
}
