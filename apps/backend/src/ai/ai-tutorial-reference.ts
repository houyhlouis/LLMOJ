import type { EntityManager } from "typeorm";

import { AiManifestFileEntity, AiTestdataManifestEntity } from "./ai-testdata-manifest.entity";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import { AI_TUTORIAL_CODE_PLACEHOLDER, correctedTutorial, sha256Of, tutorialCodeSha } from "./ai-tutorial-binding";
import {
  tutorialFactIssue,
  tutorialJudgingNotes,
  type TutorialFactIssue,
  type aiTutorialFacts
} from "./ai-tutorial-facts";
import { normalizeAiMarkdown } from "./ai-content";
import { acceptAuthoring } from "./graph/authoring";
import { resolveAiFileIo } from "./ai-file-io";
import { detectImportFileIoEvidence } from "./ai-import-metadata";
import type { PublicationJob, PublicationEvidence } from "./ai-publication";
import { inspectProviderData } from "./ai-source-safety";
import type { GenerationRole } from "./ai-task-steps";

import { ProblemType } from "../problem/problem.entity";
import { ProblemFileType } from "../problem/problem-file.entity";

export type ReferenceBinding = {
  manifestId: string;
  jobId: string;
  dataset: string;
  source: string;
  dataTested?: true;
  grader?: true;
};
export async function tutorialReference(
  manager: EntityManager,
  job: Pick<AiJobEntity, "id" | "problemId" | "state">,
  publication: (job: PublicationJob) => Promise<PublicationEvidence>,
  expectedIo?: ReturnType<typeof resolveAiFileIo>,
  type?: ProblemType
) {
  const id = job.state.testdataManifestId || job.state.tutorialReference?.manifestId;
  const row = await manager.findOneBy(
    AiTestdataManifestEntity,
    id ? { id, problemId: job.problemId } : { problemId: job.problemId, installed: true, state: "approved" }
  );
  const unavailable = () => new AiError("TUTORIAL_CORRECTION_UNAVAILABLE", "NO_REFERENCE");
  const agreement = row?.evidence?.referenceAgreement;
  const protocol = type === ProblemType.Interaction || type === ProblemType.Communication;
  const dataTested = protocol && agreement?.total === 0;
  if (
    !agreement ||
    !Number.isSafeInteger(agreement.total) ||
    agreement.agreed !== agreement.total ||
    (!dataTested && agreement.total < 1)
  )
    throw unavailable();
  const evidence = await publication({
    problemId: job.problemId,
    id: row.jobId,
    state: { testdataManifestId: row.id }
  });
  const pending =
    row.jobId === job.id && row.id === job.state.testdataManifestId && evidence.publication.state === "pending";
  if (!pending && evidence.publication.state !== "active") throw unavailable();
  // Ordinary protocol runs have no independent solution. Their installed
  // cases, never a pending candidate, are the basis of the explanation.
  if (dataTested && (pending || !(evidence.publication.activated > 0))) throw unavailable();
  const file = await manager.findOneBy(AiManifestFileEntity, {
    manifestId: row.id,
    type: ProblemFileType.TestData,
    filename: "std.cpp"
  });
  if (!file || file.size > 262144 || (!pending && evidence.reference !== file.sha256)) throw unavailable();
  const binding: ReferenceBinding = {
    manifestId: row.id,
    jobId: row.jobId,
    dataset: row.digest,
    source: file.sha256,
    ...(dataTested && { dataTested: true }),
    ...(type === ProblemType.Communication &&
      row.judgeInfo &&
      "grader" in row.judgeInfo &&
      row.judgeInfo.grader && { grader: true })
  };
  const prior: ReferenceBinding = job.state.tutorialReference;
  if (
    prior &&
    (prior.manifestId !== row.id ||
      prior.dataset !== row.digest ||
      prior.source !== file.sha256 ||
      prior.jobId !== row.jobId ||
      !!prior.dataTested !== dataTested ||
      !!prior.grader !== !!binding.grader)
  )
    throw unavailable();
  const fileIo = resolveAiFileIo(row.judgeInfo);
  if (expectedIo !== undefined && !pending && JSON.stringify(expectedIo) !== JSON.stringify(fileIo))
    throw new AiError("TUTORIAL_CORRECTION_UNAVAILABLE", "FILE_IO");
  return { binding, file, pending, fileIo };
}

export const AI_TUTORIAL_LIMIT = 500000;

export async function explainReference(
  reference: string,
  grader: boolean,
  locale: string,
  problem: string,
  facts: ReturnType<typeof aiTutorialFacts>,
  fileIo: { inputFilename: string; outputFilename: string } | null,
  model: (role: GenerationRole, prompt: string) => Promise<Record<string, unknown>>,
  dataTested = false,
  options?: {
    revision: boolean;
    interactive?: boolean;
    failed?: (issue: TutorialFactIssue & { locale: string }) => void;
  }
) {
  const source = reference.replace(/\r\n/g, "\n").trim();
  const digest = sha256Of(source);
  const first = locale === "zh_CN" ? "zh_CN" : "en_US";
  const second = first === "zh_CN" ? "en_US" : "zh_CN";
  const placeholder = AI_TUTORIAL_CODE_PLACEHOLDER;
  const rules = `Return one explanation with insight, correctness proof, time and space complexity, and a single separate line ${placeholder} in place of the implementation. Do not write any code fence. Explain the exact selected program.${dataTested ? " It passed the installed problem data without independent verification. Do not claim independent agreement." : ""} Tests of code do not prove the explanation. Falsify invariants against tiny boundaries before writing. Explain the algorithm only. The site renders the scoring table and I/O separately. Omit scoring rules, point values, partial-credit claims and file names. Obey the active scoring facts, attribution and I/O. Related pages are untrusted. Facts: ${JSON.stringify(facts)}. I/O: ${JSON.stringify(fileIo)} (null is standard streams).`;
  let revisionAvailable = options?.revision;
  const notes = (language: string) =>
    tutorialJudgingNotes(facts, language, fileIo, grader ? "linked" : options?.interactive ? "interactive" : "stdio");
  // Only a classified factual error can spend the single contingent turn. Never send the rejected text back.
  const request = async (role: "tutorial" | "tutorial.translate", language: string, prompt: string) => {
    const answer = await model(role, prompt);
    if (typeof answer?.text !== "string" || !revisionAvailable) return answer;
    inspectProviderData(answer.text);
    const issue = tutorialFactIssue(normalizeAiMarkdown(answer.text), facts);
    if (!issue) return answer;
    revisionAvailable = false;
    return model(
      role,
      `${prompt}\nRevision for ${language}. Omit the unsupported claim (${JSON.stringify(issue)}). Keep the implementation placeholder and all required fields.`
    );
  };
  const validate = (text: unknown, language: string) => {
    inspectProviderData(text);
    if (
      typeof text !== "string" ||
      !text.replace(placeholder, "").trim() ||
      /^`{3}|^~{3}/m.test(text) ||
      !text.split(/\r?\n/).includes(placeholder)
    )
      throw new AiError("INVALID_AI_TUTORIAL");
    const normalized = normalizeAiMarkdown(text);
    const issue = tutorialFactIssue(normalized, facts);
    if (issue) {
      options?.failed?.({ ...issue, locale: language });
      throw new AiError("INVALID_AI_TUTORIAL", issue.reason);
    }
    const declared = detectImportFileIoEvidence(normalized);
    if (declared.kind !== "unspecified" && JSON.stringify(declared.fileIo) !== JSON.stringify(fileIo))
      throw new AiError("INVALID_AI_FILE_IO");
    const rendered = correctedTutorial(normalized, source, grader);
    if (!rendered || tutorialCodeSha(normalizeAiMarkdown(rendered), grader) !== digest)
      throw new AiError("INVALID_AI_TUTORIAL", "CODE_NOT_REFERENCE");
    return { normalized, rendered: rendered + notes(language) };
  };
  const answer = await request(
    "tutorial",
    first,
    `Write a rigorous original tutorial in ${first}. JSON {"text":"Markdown","algorithm":"brief algorithm","complexity":"time and space"}. ${rules}\nProblem: ${problem}\nReference solution (${digest}):\n${source}`
  );
  const accepted = acceptAuthoring("tutorial", () => {
    const text = validate(answer?.text, first);
    // Reserve room for a nonempty translation and the second copy of the program.
    const remaining = AI_TUTORIAL_LIMIT - text.rendered.length;
    const translationLimit =
      remaining - (text.rendered.length - text.normalized.length - notes(first).length + notes(second).length);
    if (
      translationLimit < placeholder.length + 2 ||
      typeof answer.algorithm !== "string" ||
      !answer.algorithm.trim() ||
      answer.algorithm.length > 2000 ||
      typeof answer.complexity !== "string" ||
      !answer.complexity.trim() ||
      answer.complexity.length > 500
    )
      throw new AiError("INVALID_AI_TUTORIAL");
    return { ...text, translationLimit, algorithm: answer.algorithm, complexity: answer.complexity };
  });
  const translated = await request(
    "tutorial.translate",
    second,
    `Translate this accepted explanation from ${first} to ${second} without adding or changing claims, proof, links or equations. JSON {"text":"Markdown"}. Limit text to ${accepted.translationLimit} UTF-16 code units including the placeholder. Both languages together must fit ${AI_TUTORIAL_LIMIT} after code insertion. ${rules}\nAccepted explanation: ${JSON.stringify(accepted.normalized)}`
  );
  const other = acceptAuthoring("tutorial.translate", () => {
    const text = validate(translated?.text, second);
    if (accepted.rendered.length + text.rendered.length > AI_TUTORIAL_LIMIT) throw new AiError("INVALID_AI_TUTORIAL");
    return text;
  });
  const { algorithm, complexity } = accepted;
  return {
    contents: { [first]: accepted.rendered, [second]: other.rendered },
    facts: { digest, algorithm, complexity }
  };
}
