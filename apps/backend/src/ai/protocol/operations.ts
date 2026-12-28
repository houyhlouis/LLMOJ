/* eslint-disable no-await-in-loop -- Protocol exchanges are ordered and share a bounded job slot. */
import {
  aiContractDigest,
  protocolTranscript,
  validProtocolReport,
  type ProtocolReport,
  type ProtocolRequest,
  type ProtocolStep
} from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import type { ProtocolSettings } from "./admission";
import { checkView, type CheckView } from "./schema";

import { prepareProtocol, type ProtocolCall } from "../ai-protocol-execution";
import { executionReceipts, reference } from "../ai-execution-receipts";
import { aiOperationKey } from "../ai-operation";
import type { GraphRun } from "../graph/engine";
import { use } from "../graph/dependencies";
import { runOperation } from "../graph/execution-port";
import type { Output } from "../graph/runner";
import { outputOf } from "../graph/state";
import { verifyOrigins } from "../ai-check-receipts";
import { receiptDigest, unproven, verifyPins } from "../verification/evidence";

import { AiError } from "../ai.types";

type Call = Omit<ProtocolCall, "operationId" | "input" | "stages" | "inspection" | "pin"> & {
  target: CheckView["simulator"];
  example?: number;
};
export type ProbeResult = { view: CheckView; receipt: string; output: Output };
const observations = new WeakMap<
  ProbeResult,
  { request: ProtocolRequest; report: ProtocolReport; pins: { id: string; digest: string }[] }
>();
export async function observe(db: EntityManager, jobId: string, item: ProbeResult) {
  const data = observations.get(item);
  if (!data || data.request.jobId !== jobId) throw unproven();
  await verifyPins(db, jobId, data.pins);
  return data;
}
function project(request: ProtocolRequest, report: ProtocolReport, call: Call, only?: ProtocolStep): CheckView {
  const stage = report.runs.filter(r => !r.flush).pop()?.stage ?? null;
  const transcript = request.taskContract.roles.flatMap(({ name }, i) => {
    if (only && i + 1 !== only) return [];
    const view = protocolTranscript(request, report, name);
    return view?.events.map(event => ({ ...event, stage: (i + 1) as ProtocolStep })) ?? [];
  });
  const scoped =
    only && request.protocol.example
      ? protocolTranscript(request, report, request.taskContract.roles[only - 1].name)
      : null;
  return checkView.parse({
    kind: call.kind,
    simulator: call.target,
    example: call.example ?? null,
    fault: call.mutation?.fault ?? null,
    stage: only ?? stage,
    status: report.status,
    diagnosis: only && stage !== only ? null : (report.diagnosis ?? null),
    transcript,
    truncated: scoped?.truncated ?? report.truncated
  });
}

export class ProtocolChecks {
  inspection: ProbeResult;
  pin: string;
  constructor(
    readonly graph: GraphRun,
    readonly settings: ProtocolSettings
  ) {}
  async execute(calls: Call[], key: string, only?: ProtocolStep) {
    const { settings, graph } = this;
    const { job, db, signal } = graph.runner;
    if (!calls.length || calls.length > 14) throw unproven();
    const requests: ProtocolRequest[] = [];
    const files = new Map<string, Output>();
    const add = (o?: Output) => {
      if (o) files.set(o.ref.id, o);
    };
    add(graph.settings);
    add(this.inspection?.output);
    for (const call of calls) {
      signal.throwIfAborted();
      const { target, example, ...args } = call;
      const input = example && settings.examples[example - 1];
      if (example && !input) throw new AiError("INVALID_TOOL_CALL");
      if (args.solution) add({ ref: args.solution });
      if (args.simulator) add({ ref: args.simulator });
      if (input) add({ ref: input.ref });
      const operationId = reference([job.id, job.input.task.settings, key, this.inspection?.receipt ?? null, call]);
      const request = await prepareProtocol(
        job,
        graph.runner.artifacts,
        settings.snapshot,
        {
          ...args,
          operationId,
          ...(this.inspection && { inspection: this.inspection.receipt, pin: this.pin }),
          ...(input && { input: input.ref, stages: input.stages }),
          wallMs: Math.min(180000, job.input.task.budget.wallMs)
        },
        { author: target === "author", independent: target === "independent", suppliedSolution: settings.source }
      );
      requests.push(request);
    }
    const node = await graph.runner.execute(
      {
        name: `protocol.${calls[0].kind}`,
        kind: "judge",
        role: "report",
        origin: "judge",
        head: (await graph.runner.workspace.snapshot(graph.runner.run, "verifier")).digest,
        parents: [...files.values()].map(o => use(o, "source")),
        basis: aiContractDigest(requests)
      },
      async () => {
        const records = [];
        for (const req of requests) {
          signal.throwIfAborted();
          await graph.runner.authorize();
          const result = await runOperation(
            graph.execution,
            db,
            job,
            req,
            async () => undefined,
            graph.runner.authorize
          );
          const { execution, operation, protocol, protocolReceiptId, validation } = result;
          records.push({ execution, operation, protocol, protocolReceiptId, validation });
        }
        return {
          bytes: Buffer.from(JSON.stringify(records)),
          executionId: records[0].operation.task || records[0].execution.attemptId
        };
      }
    );
    const results = JSON.parse(node.bytes.toString());
    if (!Array.isArray(results) || results.length !== requests.length) throw unproven();
    const evidence: ProbeResult[] = [];
    for (const [i, request] of requests.entries()) {
      const result = results[i];
      const report: ProtocolReport = result.protocol;
      const operationKey = aiOperationKey(job.id, request);
      if (operationKey !== result.operation?.key || !validProtocolReport(request, report)) throw unproven();
      const rows = executionReceipts(request, operationKey, result);
      const terminal = rows[rows.length - 1];
      if (
        terminal.id !== result.protocolReceiptId ||
        terminal.outcome !== (report.status === "passed" ? "pass" : "fail") ||
        (report.runs.length && !terminal.fresh)
      )
        throw unproven();
      await verifyOrigins(db.manager, rows);
      const pins = rows.map(row => ({ id: row.id, digest: receiptDigest(row) }));
      await verifyPins(db.manager, job.id, pins);
      const item = Object.freeze({
        view: checkView.parse(project(request, report, calls[i], only)),
        receipt: terminal.id,
        output: outputOf(node)
      });
      observations.set(item, { request, report, pins });
      evidence.push(item);
    }
    return evidence;
  }
  async inspect() {
    const [result] = await this.execute(
      [{ kind: "inspect", target: this.settings.snapshot.helper ? "author" : "none" }],
      "inspect"
    );
    this.inspection = result;
    this.pin = observations.get(result).report.pin;
    return result;
  }
}
