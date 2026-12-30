import {
  AI_DOMAIN_LIMIT,
  aiContractDigest,
  type AiFiniteDomain,
  type AiVerificationPolicy
} from "@libreoj/judge-protocol";

import type { AiProblemSnapshot } from "./ai-artifact-publisher.service";
import type { allocateAiTestcases } from "./ai-case-allocation";
import { allocateAiFuzzCases } from "./ai-testdata-quality";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";

type Allocation = ReturnType<typeof allocateAiTestcases>;

export class ValidatorChanged extends Error {}

function eligibleWorkers(job: AiJobEntity) {
  return job.state.workflow?.contract?.available?.filter(
    worker =>
      worker.buildReceipts === 1 &&
      worker.verificationReceipts === 1 &&
      worker.protectedSamples === 1 &&
      (!job.state.dataset || worker.datasetSeeds === 1) &&
      (!job.state.wholeProgram || (worker.wholeProgram === 1 && worker.selfEvalProbe === 1)) &&
      (!job.state.developmentCases || worker.filteredQualification === 1) &&
      (!job.state.sharedQualificationEnabled || worker.sharedQualification === 1)
  );
}

export function verificationPolicy(
  job: AiJobEntity,
  exhaustive?: AiFiniteDomain[]
): { verification?: AiVerificationPolicy } {
  if (job.state.verificationVersion !== 1) return {};
  const requested = job.input?.features?.developmentCases;
  if (requested && job.state.developmentCases === undefined) {
    const workers = eligibleWorkers(job);
    if (workers?.length)
      job.state.developmentCases = workers.some(worker => worker.filteredQualification === 1) ? requested : 0;
  }
  return {
    verification: {
      version: 1,
      ...(job.state.developmentCases && { developmentCases: job.state.developmentCases }),
      task: aiContractDigest({ snapshot: job.state.workflow?.contract?.snapshot, plan: job.state.plan?.subtasks }),
      ...(exhaustive?.length && { exhaustive })
    }
  };
}

export function differentialCases(job: AiJobEntity, exhaustive: AiFiniteDomain[] = [], requested = 64) {
  const ordinary = job.state.plan.subtasks.filter(subtask => !exhaustive.some(d => d.subtask === subtask.id));
  return ordinary.length ? allocateAiFuzzCases(ordinary, requested) : [];
}

/** A closed input specification can skip neighbour exploration. */
export function finiteInputs(original: string): string[] | null {
  const line = original
    .replace(/^(?:输入)?(?:为)?(?:一个|单个)整数\s*/, "One integer ")
    .replace(/。$/, ".")
    .replace(/（/g, "(")
    .replace(/）/g, ")");
  const range =
    /^(?:one|a single|an) integer ([a-z]) (?:in )?\[(-?\d+),\s*(-?\d+)\]\.?$/i.exec(line) ||
    /^(?:one|a single|an) integer ([a-z])\s*\((-?\d+)\s*(?:<=|≤)\s*\1\s*(?:<=|≤)\s*(-?\d+)\)\.?$/i.exec(line);
  if (range) {
    const lo = Number(range[2]);
    const hi = Number(range[3]);
    if (Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && hi >= lo && hi - lo < 1000)
      return Array.from({ length: hi - lo + 1 }, (_, i) => `${lo + i}\n`);
  }
  const literal = /^Finite inputs:\s*(\[.*\])$/i.exec(original);
  if (literal) {
    try {
      const values: unknown = JSON.parse(literal[1]);
      if (
        Array.isArray(values) &&
        values.length > 0 &&
        values.length <= 1000 &&
        values.every(value => typeof value === "string" && Buffer.byteLength(value) <= 4096) &&
        new Set(values).size === values.length
      )
        return values;
    } catch {
      return null;
    }
  }
  return null;
}

function domainIdentity(job: AiJobEntity) {
  return aiContractDigest({
    task: verificationPolicy(job).verification?.task,
    exploration: AI_DOMAIN_LIMIT,
    validator: job.state.validatorCode,
    plan: job.state.plan
  });
}

export function rememberDomain(job: AiJobEntity, domain: AiFiniteDomain) {
  const identity = domainIdentity(job);
  const previous = job.state.discoveredDomains;
  const domains: AiFiniteDomain[] = previous?.identity === identity ? previous.domains : [];
  if (domains.some(d => d.subtask === domain.subtask)) throw new AiError("INVALID_SANDBOX_RESPONSE");
  job.state.discoveredDomains = { identity, domains: [...domains, domain] };
}

export function finiteDomains(job: AiJobEntity, snapshot: AiProblemSnapshot): AiFiniteDomain[] {
  if (job.state.verificationVersion !== 1) return [];
  const { subtasks }: { subtasks: { id: number }[] } = job.state.plan;
  const saved = job.state.discoveredDomains;
  const result: AiFiniteDomain[] = saved?.identity === domainIdentity(job) ? [...saved.domains] : [];
  if (!snapshot.statements?.length) return result;
  for (const { id } of subtasks) {
    if (result.some(d => d.subtask === id)) continue;
    const inputs = snapshot.statements.map(statement => {
      const sections = statement.contentSections?.filter(
        section =>
          section.type === "Text" && /^(input|input format|输入|输入格式)$/i.test(section.sectionTitle?.trim() ?? "")
      );
      if (sections?.length !== 1) return null;
      const text = sections[0].text?.trim() || "";
      if (subtasks.length === 1) return finiteInputs(text);
      const lines = text.split(/\r?\n/).filter(line => new RegExp(`^Subtask ${id}: `, "i").test(line));
      return lines.length === 1 ? finiteInputs(lines[0].replace(/^Subtask \d+: /i, "")) : null;
    });
    const [first] = inputs;
    const required =
      Math.ceil(64 / subtasks.length) +
      Math.max(2, Math.ceil((job.state.developmentCases || 64) / subtasks.length)) +
      (job.input?.count || 0) +
      (snapshot.samples?.length || 0) +
      (snapshot.judgeInfo?.hiddenSamples?.length || 0);
    if (
      first &&
      first.length <= required &&
      inputs.every(values => aiContractDigest(values) === aiContractDigest(first))
    )
      result.push({ subtask: id, inputs: first });
  }
  return result;
}

export function allocateFiniteDomains(allocation: Allocation, domains: AiFiniteDomain[]): Allocation {
  if (!domains.length) return allocation;
  const sizes = new Map(domains.map(domain => [domain.subtask, domain.inputs.length]));
  const allocations = allocation.allocations.map(row => {
    const count = sizes.get(row.id) || row.count;
    return { ...row, count, pointsPerCase: row.points / count };
  });
  const cases = allocations.flatMap(row =>
    Array.from({ length: row.count }, (_, i) => ({ subtask: row.id, seed: i + 1 }))
  );
  if (cases.length > 1000) throw new AiError("TEST_COUNT_COVERAGE_EXCEEDED");
  return {
    ...allocation,
    allocations,
    cases,
    count: cases.length,
    pointsPerCase: null,
    capacity: allocation.capacity.filter(row => !sizes.has(row.subtask))
  };
}

export function sharedQualification(job: AiJobEntity, traditional: boolean) {
  if (!traditional || job.input?.features?.sharedQualification !== 1) return false;
  if (job.state.sharedQualificationEnabled !== undefined) return job.state.sharedQualificationEnabled === true;
  const workers = job.state.workflow?.contract?.available;
  const enabled =
    !!workers?.length &&
    (job.state.verificationVersion === 1
      ? eligibleWorkers(job).some(worker => worker.sharedQualification === 1)
      : workers.every(worker => worker.sharedQualification === 1)) &&
    (job.state.verificationVersion === 1 || (!job.state.plan.needsSpj && !job.state.checkerCode));
  // Older jobs already chose a path before this switch existed.
  if (job.input.features.verificationReceipts === 1)
    job.state.sharedQualificationEnabled = enabled && job.state.verificationVersion === 1;
  return job.state.sharedQualificationEnabled ?? enabled;
}
