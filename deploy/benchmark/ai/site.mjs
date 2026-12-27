import { randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { peerHttp } from "../../dev/ownership.mjs";
import { actionProof, apiClient, login } from "../load.mjs";
import { scriptedModel } from "./provider.mjs";

const actions = { "problem/createProblem": "create_problem", "submission/submit": "submit_problem" };
export async function client({ url, username, password, assertOwnership }) {
  const address = new URL(url);
  if (
    address.origin + "/api" !== url ||
    address.hostname !== "127.0.0.1" ||
    address.protocol !== "http:" ||
    !address.port ||
    ["2002", "29533"].includes(address.port)
  )
    throw new Error("NOT_DISPOSABLE");
  if (typeof assertOwnership !== "function") throw new Error("SOCKET_OWNERSHIP_NOT_PROVEN");
  const request = apiClient({ url: address.origin, timeoutMs: 30000 }, (target, init) =>
    peerHttp.fetch(target, init, assertOwnership)
  );
  const call = async (...args) => {
    await assertOwnership(Number(address.port));
    return request(...args);
  };
  const token = await login(call, { username, password }, 30000);
  return async (route, params = {}, { signal, method } = {}) => {
    const proof = actions[route] && (await actionProof(call, actions[route], 30000, token));
    return await call(route, params, { proof, token, signal, method });
  };
}

export async function configure(api, provider, { adapter = "chat", background = false, live } = {}) {
  if (live) {
    const { requests, tokens } = live.budget;
    const policy = await api("site-management/updateAiPolicy", {
      paused: false,
      userDailyTokens: tokens,
      userDailyRequests: requests,
      jobRequests: requests,
      concurrentRequests: 1
    });
    if (
      policy.paused !== false ||
      policy.userDailyTokens !== tokens ||
      policy.userDailyRequests !== requests ||
      policy.jobRequests !== requests
    )
      throw new Error("UNCONFIRMED_BUDGET");
  }
  const config = await api("ai/saveConfiguration", {
    llm: live?.llm ?? {
      type: adapter,
      model: scriptedModel,
      baseUrl: provider.url,
      apiKey: randomBytes(24).toString("hex"),
      maxTokens: 16384,
      structuredOutput: "json_schema",
      responsesRecovery: background ? "background" : "off"
    },
    search: { type: "tavily", baseUrl: provider.url, apiKey: randomBytes(24).toString("hex") },
    autoOnSave: false,
    sourcePolicy: "optional"
  });
  if (!config.llm?.hasKey) throw new Error("LLM_NOT_CONFIGURED");
}

export function statementOf({ statements, samples }) {
  const localizedContents = statements.map(({ locale, title, description, input, output, limitsAndHints }) => {
    const names =
      locale === "zh_CN"
        ? ["题目描述", "输入格式", "输出格式", "样例", "数据范围与提示"]
        : ["Description", "Input", "Output", "Sample", "Limits And Hints"];
    const field = (i, text) => ({ type: "Text", sectionTitle: names[i], text });
    return {
      locale,
      title,
      contentSections: [
        field(0, description),
        field(1, input),
        field(2, output),
        ...samples.map((_, sampleId) => ({
          type: "Sample",
          sampleId,
          text: "",
          sectionTitle: names[3] + (samples.length > 1 ? " " + (sampleId + 1) : "")
        })),
        field(4, limitsAndHints)
      ]
    };
  });
  return { localizedContents, samples, problemTagIds: [] };
}

export async function createPrivate(api, fixture) {
  const { id } = await api("problem/createProblem", { type: fixture.type, statement: statementOf(fixture) });
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("PROBLEM_NOT_CREATED");
  return id;
}

export function scopeOf(fixture, track) {
  if (track === "T2" && fixture.type !== "Traditional") throw new Error("NO_PROTOCOL_DIFFERENTIAL");
  // The legacy API accepts grader mode only at import time. Include the additional work in every arm.
  if (track === "T1" || track === "T8" || fixture.communicationMode === "grader") return "import";
  return "testdata";
}

export async function prepareJob(api, fixture, { track = "T4", count = 10,engine } = {}) {
  const action = scopeOf(fixture, track);
  if (action === "import") {
    const params = {
      action,
      count,
      problemType: fixture.type,
      markdown: fixture.markdown,
      ...(fixture.communicationMode ? { communicationMode: fixture.communicationMode } : {})
    };
    if(track==="T1")params.workflow="draft_only";
    if(engine||track==="T1"){
      const {materialHandle,scope}=await api("ai/importPreflight",{...params,stageMaterial:true});
      if(!materialHandle||!scope||scope.unavailable.length)throw new Error("MATERIAL_UNAVAILABLE");
      delete params.markdown;
      params.materialHandle=materialHandle;
    }else await api("ai/importPreflight", params);
    return params;
  }
  const problemId = await createPrivate(api, fixture);
  if (fixture.type === "Traditional") {
    const { timeLimit, memoryLimit, fileIo } = fixture.judgeInfo;
    await api("problem/updateProblemJudgeInfo", {
      problemId,
      submittable: false,
      judgeInfo: {
        timeLimit,
        memoryLimit,
        fileIo,
        runSamples: true,
        subtasks: null,
        checker: { type: "tokens", caseSensitive: true }
      }
    });
  }
  return { action, problemId, count };
}

export async function startJob(api, fixture, options = {}) {
  const params = options.params ?? (await prepareJob(api, fixture, options));
  const { job } = await api("ai/start", params);
  if (!job?.id) throw new Error("JOB_NOT_CREATED");
  return job.id;
}

export async function waitJob(api, id, { timeoutMs = 120000, tick, pollMs = 250, engine } = {}) {
  let revision;
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    await tick?.();
    if (engine) {
      try {
        const response = await api("ai/v2/jobs/" + id, revision ? { ifRevision: revision } : {}, { method: "GET" });
        if (response.id !== id || (!response.unchanged && response.engine !== engine))
          throw new Error("ENGINE_MISMATCH");
        revision = response.revision;
        if (response.unchanged || ["queued", "running"].includes(response.status)) {
          await pause(pollMs);
          continue;
        }
      } catch (err) {
        if (err.message !== "HTTP_409") throw err;
        await pause(pollMs);
        continue;
      }
    }
    const { job } = await api("ai/jobDetail", { id });
    if (job?.id !== id) throw new Error("JOB_NOT_FOUND");
    if (!["queued", "running"].includes(job.status)) return job;
    await pause(pollMs);
  }
  await api("ai/cancel", { id }).catch(() => {});
  throw new Error("TIMEOUT");
}
