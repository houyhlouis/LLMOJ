import { aiContractDigest } from "@libreoj/judge-protocol";

import { taskSpecification } from "./context";
import { scopeOf, sessionOperation, type ModelSession } from "./session";

import { generatedPublicHeaders, releasedHeaders } from "../ai-attachment-review";
import { authoredSource, promptSource, publicPromptHeaders } from "../ai-prompt-projection";
import type { AiSessionEntity } from "../operation/operation.entity";
import { problemSnapshot } from "../tools/execution";
import type { Artifact } from "../v2/contracts";
import { check } from "../v2/schema";

/** Pin the sanitized view once. Every session can range-read the exact statements behind the prefix. */
export async function specification(s: ModelSession, active: AiSessionEntity, signal: AbortSignal) {
  const scope = scopeOf(s);
  const { task } = s.job.input;
  const base = await s.workspace.snapshot(scope, "verifier");
  const path = "problem/specification.json";
  const existing = base.entries.find(e => e.name === path);
  if (existing) {
    const { info, bytes } = await s.artifacts.read(scope, existing.ref, "public");
    check(info.role === "specification" && info.origin === "snapshot");
    return bytes.toString();
  }
  const snapshot = await problemSnapshot(s);
  const translation = s.job.state.generatedTranslation;
  const source = authoredSource(promptSource(snapshot), translation);
  const headers = publicPromptHeaders(source, releasedHeaders(s.job), generatedPublicHeaders(s.job, snapshot));
  const subtasks = (snapshot.judgeInfo?.subtasks ?? []).map((item, index) => ({
    id: index + 1,
    points: item.points,
    constraints: undefined
  }));
  const spec = taskSpecification(snapshot, {
    contract: task.contract,
    reading: s.reading,
    translation,
    headers: Object.entries(headers).map(([filename, code]) => ({ filename, code })),
    ...(subtasks.length && { subtasks })
  });
  if (!active.budget.tools) return spec;
  const entries = [...base.entries];
  const plan = {
    version: 1 as const,
    kind: "tool" as const,
    node: "problem.specification",
    sessionId: s.id,
    jobId: scope.jobId,
    inputs: [task.source],
    requires: [],
    deadline: active.expiresAt.toISOString(),
    workspaceHead: base.digest,
    policy: aiContractDigest([task.snapshot, spec]),
    limits: active.budget
  };
  return await sessionOperation(
    s,
    plan,
    signal,
    {},
    async () => spec,
    async (lease, _op, stop) => {
      const add = async (name: string, role: Artifact["role"], content: string) => {
        stop.throwIfAborted();
        const { ref } = await s.artifacts.put(
          lease,
          { name, role, visibility: "public", origin: "snapshot", parents: [], expiresAt: null },
          Buffer.from(content)
        );
        entries.push({ name, ref });
        return ref;
      };
      const output = await add(path, "specification", spec);
      for (const [index, statement] of source.statements.entries()) {
        const text = [
          statement.title,
          ...statement.contentSections.flatMap(section => [section.sectionTitle, section.text])
        ].join("\n");
        // eslint-disable-next-line no-await-in-loop -- Limit concurrent storage work under the job quota.
        await add(`problem/statement.${index}.txt`, "statement", text);
      }
      const workspace = await s.workspace.prepare(lease, base.digest, entries);
      await s.authorize();
      stop.throwIfAborted();
      await s.operations.complete(lease, { output, workspace });
      return spec;
    }
  );
}
