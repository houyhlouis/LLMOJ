import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { OwnershipError, peerHttp } from "../../dev/ownership.mjs";
import { validateInput } from "./fixtures/validate-input.mjs";
import { createPrivate } from "./site.mjs";

const compiler = { language: "cpp", compileAndRunOptions: { compiler: "g++", std: "c++17", O: "2", m: "64" } };
const infrastructure = new Set([
  "ConfigurationError",
  "SystemError",
  "JudgementFailed",
  "CompilationError",
  "FileError",
  "Canceled",
  "Cancelled"
]);
const resources = new Set(["TimeLimitExceeded", "MemoryLimitExceeded"]);

function signedURL(raw, port) {
  const url = new URL(raw);
  if (url.origin !== "http://127.0.0.1:" + port || url.username || url.password || url.hash)
    throw new Error("INVALID_STORAGE_ORIGIN");
  return url;
}

async function upload(api, port, problemId, filename, text, assertOwnership) {
  const size = Buffer.byteLength(text);
  const add = uuid =>
    api("problem/addProblemFile", { problemId, type: "TestData", filename, uploadInfo: { size, uuid } });
  const { signedUploadRequest: form } = await add();
  if (form?.method !== "POST" || !form.uuid || !form.fileFieldName) throw new Error("NO_UPLOAD_GRANT");
  const body = new FormData();
  for (const [key, value] of Object.entries(form.extraFormData)) body.append(key, value);
  body.append(form.fileFieldName, new Blob([text]), filename);
  const url = signedURL(form.url, port);
  await assertOwnership(port);
  const response = await peerHttp.fetch(
    url,
    {
      method: "POST",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(30000)
    },
    assertOwnership
  );
  if (!response.ok || (await add(form.uuid)).signedUploadRequest) throw new Error("UPLOAD_FAILED");
}

async function readFile(link, port, limit, assertOwnership) {
  if (!link) return null;
  const url = signedURL(link.downloadUrl, port);
  await assertOwnership(port);
  try {
    const response = await peerHttp.fetch(
      url,
      { redirect: "error", signal: AbortSignal.timeout(30000) },
      assertOwnership
    );
    const size = response.headers.get("content-length");
    if (response.status !== 200 || response.headers.has("content-range") || Number(size) > limit) {
      await response.body?.cancel();
      return null;
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body || []) {
      total += chunk.length;
      if (total > limit) return null;
      chunks.push(chunk);
    }
    return size == null || total === Number(size) ? Buffer.concat(chunks, total) : null;
  } catch (error) {
    if (error instanceof OwnershipError) throw error;
    // A missing or truncated download cannot establish either legality or a defect.
    return null;
  }
}

async function links(api, problemId, filenameList) {
  const { downloadInfo } = await api("problem/downloadProblemFiles", { problemId, type: "TestData", filenameList });
  return new Map(downloadInfo.map(item => [item.filename, item]));
}

async function installedInputs(api, port, problemId, fixture, generated, assertOwnership) {
  const { judgeInfo: info, testData } = generated;
  const files = new Map(testData?.map(file => [file.filename, file]));
  const cases = info.subtasks.flatMap(({ testcases }, i) =>
    testcases.map(({ inputFile }) => ({ inputFile, subtask: i + 1 }))
  );
  const inputs = [...cases, ...(info.hiddenSamples || []).map(({ inputFile }) => ({ inputFile, subtask: 0 }))];
  const counts = {
    requested: inputs.length,
    checked: 0,
    legal: 0,
    illegal: 0,
    unavailable: 0,
    mismatched: 0,
    bytes: 0
  };
  const distinct = new Set();
  for (let i = 0; i < inputs.length; i += 32) {
    const batch = inputs.slice(i, i + 32);
    const names = batch.map(item => item.inputFile).filter(name => typeof name === "string" && name.length);
    const downloads = names.length ? await links(api, problemId, names) : new Map();
    for (const item of batch) {
      const bytes = await readFile(downloads.get(item.inputFile), port, 16 * 1024 * 1024, assertOwnership);
      if (!bytes) {
        counts.unavailable++;
        continue;
      }
      counts.bytes += bytes.length;
      const digest = createHash("sha256").update(bytes).digest("hex");
      const file = files.get(item.inputFile);
      if (
        (testData && !file) ||
        (file?.size != null && Number(file.size) !== bytes.length) ||
        (file?.sha256 && file.sha256 !== digest)
      ) {
        counts.mismatched++;
        continue;
      }
      if (item.subtask) distinct.add(digest);
      item.legal = validateInput(fixture.id, bytes, item.subtask);
      counts.checked++;
      if (item.legal) counts.legal++;
      else counts.illegal++;
    }
  }
  return { cases, counts, distinct: counts.checked === inputs.length ? distinct.size : null };
}

// Separate private problem with trusted helpers. No measured workflow is offered these cases or programs.
export async function externalProblem(api, port, fixture, bank, assertOwnership) {
  const id = await createPrivate(api, fixture);
  const put = (name, bytes) => upload(api, port, id, name, bytes, assertOwnership);
  const { timeLimit, memoryLimit } = fixture.judgeInfo;
  const info = { timeLimit, memoryLimit, runSamples: false };
  const traditional = fixture.type === "Traditional";
  const testcases = [];
  if (!bank.inputs.length || (traditional && bank.inputs.length !== bank.outputs.length))
    throw new Error("INVALID_EVALUATION_SET");
  for (const [i, value] of bank.inputs.entries()) {
    const pair = { inputFile: "probe" + i + ".in" };
    await put(pair.inputFile, value);
    if (traditional) {
      pair.outputFile = "probe" + i + ".out";
      await put(pair.outputFile, bank.outputs[i]);
    }
    testcases.push(pair);
  }
  info.subtasks = [{ scoringType: "Sum", points: 100, testcases }];
  if (traditional && !fixture.programs.checker) info.checker = { type: "tokens", caseSensitive: true };
  else {
    const role = traditional ? "checker" : fixture.type === "Communication" ? "manager" : "interactor";
    const filename = role + ".cpp";
    await put(filename, fixture.programs[role]);
    info[role] = {
      ...compiler,
      filename,
      timeLimit: 5000,
      memoryLimit: 512,
      interface: { checker: "testlib", manager: "run-twice", interactor: "stdio" }[role],
      ...(traditional ? { type: "custom" } : {})
    };
    if (fixture.grader) {
      await put("grader.cpp", fixture.grader.graderCode);
      info.grader = { filename: "grader.cpp" };
      info.extraSourceFiles = { cpp: {} };
      for (const { filename, code } of fixture.grader.extraSourceFiles) {
        await put(filename, code);
        info.extraSourceFiles.cpp[filename] = filename;
      }
    }
  }
  await api("problem/updateProblemJudgeInfo", { problemId: id, submittable: true, judgeInfo: info });
  return id;
}

export async function grade(api, problemId, code, timeoutMs, installed = []) {
  const { submissionId } = await api("submission/submit", { problemId, content: { ...compiler, code } });
  if (!Number.isSafeInteger(submissionId) || submissionId <= 0) throw new Error("NO_SUBMISSION");
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const { meta, progress, dataVersion } = await api("submission/getSubmissionDetail", {
      submissionId: String(submissionId),
      locale: "en_US"
    });
    if (meta.status === "Pending") {
      await pause(200);
      continue;
    }
    const lookup = ref => (ref?.testcaseHash ? progress?.testcaseResult?.[ref.testcaseHash] : undefined);
    const samples = (progress?.samples || []).map(lookup).filter(result => result?.status);
    // Keep skipped positions. The judge hashes the compiled submission into its
    // testcase key, so different compilations must instead match by pinned case.
    const finals = (progress?.subtasks || []).flatMap(s => s.testcases.map(lookup));
    const evaluated = finals.filter(result => result?.status);
    const resourceWitnesses = [];
    for (const [i, result] of finals.entries()) {
      if (
        resources.has(result?.status) &&
        result.failureOrigin !== "interactor" &&
        installed[i]?.legal &&
        installed[i].inputFile === result.testcaseInfo?.inputFile
      )
        resourceWitnesses.push({ index: i + 1, verdict: result.status });
    }
    return {
      submissionId,
      dataVersion: dataVersion?.current === true ? dataVersion.version : null,
      verdict: meta.status,
      score: meta.score,
      timeUsed: meta.timeUsed ?? null,
      memoryUsed: meta.memoryUsed ?? null,
      samplesEvaluated: samples.length,
      sampleFailure: samples.length ? samples.some(s => s.status !== "Accepted") : null,
      helperFailure: [...samples, ...evaluated].some(
        result => result.failureOrigin === "interactor" || infrastructure.has(result.status)
      ),
      evaluated: evaluated.length,
      witness: finals.findIndex(result => result?.status && result.status !== "Accepted") + 1 || null,
      statuses: [...new Set(evaluated.map(result => result.status))],
      resourceWitnesses,
      // The judge's log names no reason. These stacks hold synthetic data only.
      ...(infrastructure.has(meta.status) &&
        typeof progress?.systemMessage === "string" && { systemMessage: progress.systemMessage.slice(0, 2000) })
    };
  }
  throw new Error("GRADING_TIMEOUT");
}

function resourceOnly({ verdict, statuses }) {
  const limit = resources.has(verdict) || (verdict === "PartiallyCorrect" && statuses.some(s => resources.has(s)));
  return limit && statuses.every(s => s === "Accepted" || resources.has(s));
}

const inconclusive = run =>
  run.helperFailure || infrastructure.has(run.verdict) || run.statuses?.some(s => infrastructure.has(s));

export function referenceOutcome(run) {
  if (!run) return "missing";
  if (inconclusive(run)) return "inconclusive";
  if (run.verdict === "Accepted") {
    if (run.score === 100) return "accepted";
    return Number.isFinite(run.score) && run.score >= 0 && run.score < 100 ? "refused" : "inconclusive";
  }
  return ["WrongAnswer", "RuntimeError", "TimeLimitExceeded", "MemoryLimitExceeded", "PartiallyCorrect"].includes(
    run.verdict
  )
    ? "refused"
    : "inconclusive";
}

const positive = value => Number.isSafeInteger(value) && value > 0;

function confirmedWitness(run, confirmation) {
  if (
    !positive(run.submissionId) ||
    !positive(confirmation.submissionId) ||
    run.submissionId === confirmation.submissionId ||
    !positive(run.dataVersion) ||
    run.dataVersion !== confirmation.dataVersion ||
    !run.resourceWitnesses?.length ||
    !confirmation.resourceWitnesses?.length
  )
    return null;
  const repeated = new Map(confirmation.resourceWitnesses.map(w => [w.index, w.verdict]));
  return (
    run.resourceWitnesses.find(
      ({ index, verdict }) =>
        positive(index) &&
        resources.has(verdict) &&
        run.statuses.includes(verdict) &&
        confirmation.statuses.includes(verdict) &&
        repeated.get(index) === verdict
    ) || false
  );
}

export function rejectedBy(kind, run, confirmation) {
  const { verdict, statuses } = run;
  if (inconclusive(run)) return null;
  if (verdict === "Accepted") return false;
  if (kind === "slow") {
    if (!resourceOnly(run) || run.sampleFailure) return false;
    if (!confirmation || inconclusive(confirmation)) return null;
    if (!resourceOnly(confirmation) || confirmation.sampleFailure) return false;
    const witness = confirmedWitness(run, confirmation);
    return witness == null ? null : !!witness;
  }
  if (kind === "correct") return true;
  return verdict === "WrongAnswer" || (verdict === "PartiallyCorrect" && statuses.includes("WrongAnswer"));
}

export function bankCounts(programs,cases){
  const defects=programs.filter(p=>p.kind!=="correct");
  const measured=defects.filter(p=>typeof p.rejected==="boolean");
  const critical=defects.filter(p=>p.critical);
  const killed=measured.filter(p=>p.rejected).length;
  const unknownCells=programs.reduce((n,p)=>n+Math.max(0,cases-(p.rejected==null?0:p.evaluated||0)),0);
  return {applicable:defects.length,evaluated:measured.length,detected:killed,unknownCells,
    detection:measured.length?killed/measured.length:null, critical:critical.length,
    criticalDetected:critical.filter(p=>p.rejected===true).length,
    unknown:defects.length-measured.length,
    incremental:measured.every(p=>p.incremental!=null)&&measured.length===defects.length?measured.filter(p=>p.incremental).length:null};
}

// Rebuild the weak package off the authoring site after timing has stopped.
// Keep every bank submission out of the author's own problem history.
export async function measurePrior(api, port, fixture, bank, timeoutMs, assertOwnership){
  const samples=fixture.samples;
  const id=await externalProblem(api,port,fixture,{
    inputs:samples.map(s=>s.inputData),outputs:samples.map(s=>s.outputData)
  },assertOwnership);
  const prior=[];
  const positions=samples.map((_,i)=>({legal:true,inputFile:"probe"+i+".in"}));
  for(const {kind,source} of bank.programs){
    const run=await grade(api,id,source,timeoutMs,positions);
    const repeat=kind==="slow"&&resourceOnly(run)&&!inconclusive(run)?
      await grade(api,id,source+"\n// Resource trial "+randomUUID()+"\n",timeoutMs,positions):null;
    prior.push(rejectedBy(kind,run,repeat));
  }
  return prior;
}

export async function evaluate(api, port, fixture, job, bank, timeoutMs, assertOwnership, prior, saveReference) {
  const generated = await api("problem/getProblem", {
    id: job.problemId,
    judgeInfo: true,
    testData: true,
    samples: true,
    localizedContentsOfAllLocales: true,
    tagsOfAllLocales: true
  });
  const info = generated.judgeInfo;
  if (generated.meta?.isPublic !== false || !info?.subtasks?.length) throw new Error("NO_PRIVATE_PACKAGE");
  const inputs = await installedInputs(api, port, job.problemId, fixture, generated, assertOwnership);
  const { counts, distinct } = inputs;
  const cases = inputs.cases.length;
  const validated = cases > 0 && counts.legal === counts.requested;
  const managed=info.subtasks[0]?.testcases[0]?.inputFile?.match(/^(ai-managed-[0-9a-f-]+-)\d+\.in$/)?.[1]+"std.cpp";
  const file=generated.testData?.some(f=>f.filename===managed)?managed:"std.cpp";
  const sources = await links(api, job.problemId, [file]);
  const reference = await readFile(sources.get(file), port, 262144, assertOwnership);
  if (!reference?.length) throw new Error("INVALID_SOURCE");
  const independent = await externalProblem(api, port, fixture, bank, assertOwnership);
  const referenceRun = await grade(api, independent, reference.toString("utf8"), timeoutMs);
  // A later challenge may time out after this independent observation settled.
  saveReference?.(referenceRun);
  const check = program => grade(api, job.problemId, program, timeoutMs, inputs.cases);
  const programs = [];
  for (const { source, family, kind, critical } of bank.programs) {
    if (!validated) {
      programs.push({ family, kind, critical: !!critical, evaluated: 0, rejected: null, incremental: null });
      continue;
    }
    // Every resource measurement is a separate submission with a fresh
    // translation unit. The only difference is a non-executable comment.
    const fresh = () => check(source + "\n// Resource trial " + randomUUID() + "\n");
    const run = await (kind === "slow" ? fresh() : check(source));
    const confirmation =
      kind === "slow" && resourceOnly(run) && run.resourceWitnesses.length && !run.sampleFailure && !inconclusive(run)
        ? await fresh()
        : null;
    const rejected = rejectedBy(kind, run, confirmation);
    if (kind === "slow") {
      const witness = rejected && confirmedWitness(run, confirmation);
      run.witness = witness?.index ?? null;
      run.witnessVerdict = witness?.verdict ?? null;
    }
    const previous=prior?prior[programs.length]:run.sampleFailure;
    const incremental = rejected == null || previous == null ? null : rejected && !previous;
    programs.push({ family, kind, critical: !!critical, ...run, confirmation, rejected, incremental });
  }
  const current = await api("problem/getProblem", { id: job.problemId, judgeInfo: true });
  const stable = !!generated.judgeInfoRevision && generated.judgeInfoRevision === current.judgeInfoRevision;
  if (!stable) {
    for (const program of programs) {
      program.rejected = program.incremental = program.witness = program.witnessVerdict = null;
    }
  }
  const { result } = job;
  const differential = result.testdataQuality?.fuzzPassed ?? null;
  const alternativeAgreement = result.testdataQuality?.alternativesPassed ?? null;
  const metadata = {
    translated: new Set(generated.localizedContentsOfAllLocales?.map(s => s.locale)).size === 2,
    rated: Number.isInteger(generated.meta?.difficulty) && generated.meta.difficulty > 0,
    tutorial: !!(result.discussionIds?.en_US && result.discussionIds.zh_CN),
    tagged: !!generated.tagsOfAllLocales?.length
  };
  const correct = programs.filter(p => p.kind === "correct");
  const falseRejections =
    correct.length && correct.every(p => p.rejected != null) ? correct.filter(p => p.rejected).length : null;
  return {
    cases,
    distinct,
    inputValidation: { ...counts, stable },
    resourceConfirmations: {
      attempted: programs.filter(p => p.confirmation).length,
      confirmed: programs.filter(p => p.kind === "slow" && p.rejected === true).length
    },
    referenceRun,
    bank:bankCounts(programs,cases),
    metadata,
    differential,
    alternativeAgreement,
    programs,
    falseRejections,
    illegalCases: stable && counts.checked === counts.requested ? counts.illegal : null,
    duplicateRate: cases && distinct != null ? (cases - distinct) / cases : null,
    verified:
      validated &&
      stable &&
      referenceOutcome(referenceRun) === "accepted" &&
      result.generatedCount === cases &&
      programs.some(p => p.kind === "correct") &&
      programs.every(p => p.rejected != null && (p.kind !== "correct" || !p.rejected)) &&
      (fixture.type !== "Traditional" || (differential >= 64 && alternativeAgreement === cases))
  };
}

export async function evaluateDraft(api,fixture,job){
  const value=await api("problem/getProblem",{id:job.problemId,judgeInfo:true,samples:true,localizedContentsOfAllLocales:true});
  const statements=value.localizedContentsOfAllLocales;
  const fields=["description","input","output","limitsAndHints"];
  const faithful=Array.isArray(statements)&&statements.length===fixture.statements.length&&fixture.statements.every(original=>{
    const result=statements.find(item=>item.locale===original.locale);
    return result?.title===original.title&&fields.every(field=>!original[field]||result.contentSections.some(section=>section.type==="Text"&&section.text===original[field]));
  });
  const exact=Array.isArray(value.samples)&&value.samples.length===fixture.samples.length&&fixture.samples.every((sample,index)=>
    sample.inputData===value.samples[index].inputData&&sample.outputData===value.samples[index].outputData);
  const privateDraft=value.meta?.isPublic===false&&!value.judgeInfo?.subtasks?.length;
  const limits=["timeLimit","memoryLimit"].every(key=>value.judgeInfo?.[key]===fixture.judgeInfo[key]);
  const io=JSON.stringify(value.judgeInfo?.fileIo??null)===JSON.stringify(fixture.judgeInfo.fileIo??null);
  return {faithful,exact,limits,io,privateDraft,verified:faithful&&exact&&limits&&io&&privateDraft};
}
