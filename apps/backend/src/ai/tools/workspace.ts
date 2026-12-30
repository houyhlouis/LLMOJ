import { aiContractDigest } from "@libreoj/judge-protocol";

import { independent, writable, type Action, type Args } from "./registry";

import { AiError } from "../ai.types";
import { artifactRows, sameRef, visible } from "../artifact/artifact-store";
import type { AiArtifactEntity } from "../artifact/artifact.entity";
import type { ModelSession } from "../model/session";
import type { ToolResult } from "../model/contracts";
import { identity } from "../operation/job-lock";
import type { Lease } from "../operation/lease";
import { AiOperationEntity } from "../operation/operation.entity";
import type { Artifact, Ref } from "../v2/contracts";
import type { WorkspaceEntry } from "../workspace/workspace-store";

type FileAction = Action<"list_files" | "read_file" | "search_files" | "write_file" | "apply_patch">;
export type Outcome = Partial<
  Pick<ToolResult, "status" | "measurements" | "changed" | "diagnostics" | "evidence" | "truncated">
> & {
  workspace?: Ref;
  executionId?: string;
};

export function detail(code: string, data: unknown) {
  return { code, text: typeof data === "string" ? data : JSON.stringify(data) };
}
export function deny(): never {
  throw new AiError("PERMISSION_DENIED");
}
export function conflict(current: string): Outcome {
  return { status: "conflict", diagnostics: [detail("CURRENT_DIGEST", current)] };
}

export function mayRead(
  row: Pick<AiArtifactEntity, "role" | "origin" | "visibility" | "sessionId">,
  s: Pick<ModelSession, "id" | "role"> & Partial<Pick<ModelSession, "job">>
) {
  if (row.visibility === "public")
    return (
      ["statement", "specification", "sample", "header"].includes(row.role) &&
      ["snapshot", "upload", "author"].includes(row.origin)
    );
  if (row.sessionId !== s.id || !visible(row, independent(s.role) ? "independent" : "development")) return false;
  return ["build", "report", "evidence", "answer"].includes(row.role)
    ? row.origin === "judge"
    : writable(s.role, s.job?.input?.policy?.engine === "hybrid").some(role => role === row.role) &&
        ["model", "judge"].includes(row.origin);
}

export function excerpt(bytes: Buffer, range: Args["read_file"]["range"]) {
  const { start, count, unit } = range;
  if (unit === "byte") {
    const value = bytes.subarray(start, start + count);
    return { text: value.toString(), truncated: start + value.length < bytes.length };
  }
  let from = 0;
  let to = 0;
  let line = 0;
  while (line < start + count && to < bytes.length) {
    const next = bytes.indexOf(10, to);
    to = next === -1 ? bytes.length : next + 1;
    if (++line <= start) from = to;
  }
  const end = Math.min(from + 8192, to);
  return { text: bytes.subarray(from, end).toString(), truncated: end < bytes.length };
}

export function patchBytes(body: Buffer, edits: Args["apply_patch"]["edits"]) {
  const parts: Buffer[] = [];
  let offset = 0;
  for (const { start, end, text } of edits) {
    if (start < offset || end > body.length || end < start) deny();
    for (const i of [start, end]) if (body[i] >= 128 && body[i] < 192) deny();
    parts.push(body.subarray(offset, start), Buffer.from(text ?? ""));
    offset = end;
  }
  const result = Buffer.concat([...parts, body.subarray(offset)]);
  if (result.length > 262144 || !result.length || !Buffer.from(result.toString()).equals(result)) deny();
  return result;
}

export class ToolWorkspace {
  private constructor(
    readonly s: ModelSession,
    readonly lease: Lease,
    readonly head: string,
    private readonly all: WorkspaceEntry[],
    readonly entries: (WorkspaceEntry & { role: Artifact["role"]; size: number })[]
  ) {}
  static async load(s: ModelSession, lease: Lease) {
    const { entries, digest } = await s.workspace.snapshot(lease, "verifier");
    if (s.correction) {
      const index = entries.findIndex(e => e.name === s.correction.name);
      if (index < 0) deny();
      const [old, next] = await artifactRows(s.db.manager, lease, [entries[index].ref, s.correction.ref]);
      if (!mayRead(old, s) || !mayRead(next, s) || old.role !== next.role) deny();
      entries[index] = s.correction;
    }
    const rows = await artifactRows(
      s.db.manager,
      lease,
      entries.map(e => e.ref)
    );
    const allowed = entries.flatMap((entry, i) =>
      mayRead(rows[i], s) ? [{ ...entry, role: rows[i].role, size: Number(rows[i].size) }] : []
    );
    return new ToolWorkspace(s, lease, digest, entries, allowed);
  }
  get view() {
    return independent(this.s.role) ? ("independent" as const) : ("development" as const);
  }
  async resolve(handle: Ref, roles: Artifact["role"][], maxBytes = 262144) {
    const { s, lease } = this;
    const [row] = await artifactRows(s.db.manager, lease, [handle]);
    if (!mayRead(row, s) || !roles.includes(row.role) || Number(row.size) > maxBytes) deny();
    if (!this.entries.some(e => sameRef(e.ref, handle))) {
      if (
        row.origin !== "judge" ||
        !["input", "build", "report", "evidence", "answer"].includes(row.role) ||
        !(await s.db.manager.existsBy(AiOperationEntity, {
          ...identity(lease),
          id: row.operationId,
          sessionId: s.id,
          kind: "judge",
          status: "completed"
        }))
      )
        deny();
    }
    return await s.artifacts.read(lease, handle, this.view);
  }
  async put(role: Artifact["role"], body: Buffer, parents: Ref[], name: string, origin: "model" | "judge" = "judge") {
    const { s, lease } = this;
    await s.authorize();
    return (
      await s.artifacts.put(
        lease,
        { role, name: `${s.id}.${name}`, origin, visibility: this.view, parents, expiresAt: null },
        body
      )
    ).ref;
  }
  async file(action: FileAction): Promise<Outcome> {
    const { entries } = this;
    switch (action.name) {
      case "list_files":
      case "search_files": {
        const files = entries.filter(e => e.name.startsWith(`${action.args.directory}/`));
        const cursor = action.args.cursor ?? 0;
        if (action.name === "list_files") {
          const page = files.slice(cursor, cursor + 16);
          const more = cursor + page.length < files.length;
          return {
            truncated: more,
            diagnostics: [
              ...(more ? [detail("CURSOR", cursor + page.length)] : []),
              ...page.map(e => detail("FILE", e))
            ]
          };
        }
        const diagnostics: ToolResult["diagnostics"] = [];
        let remaining = 1024 * 1024;
        let next = cursor;
        for (const e of files.slice(cursor, cursor + 16)) {
          if (e.size > remaining) {
            if (next === cursor) {
              next++;
              diagnostics.push(detail("USE_RANGES", e.ref));
            }
            break;
          }
          next++;
          remaining -= e.size;
          // eslint-disable-next-line no-await-in-loop -- Stop reading once the result fills.
          const { bytes } = await this.resolve(e.ref, [e.role], 1024 * 1024);
          let line = 0;
          for (const match of bytes.toString().matchAll(/[^\n]+|\n/g)) {
            if (match[0] === "\n") {
              line++;
              continue;
            }
            const at = match[0].indexOf(action.args.literal);
            if (at < 0) continue;
            diagnostics.push(
              detail("MATCH", { name: e.name, ref: e.ref, line, text: match[0].slice(Math.max(0, at - 48), at + 160) })
            );
            if (diagnostics.length === 16) return { truncated: true, diagnostics };
          }
        }
        if (next < files.length) diagnostics.unshift(detail("CURSOR", next));
        return { truncated: next < files.length || diagnostics.some(d => d.code === "USE_RANGES"), diagnostics };
      }
      case "read_file": {
        const { artifact, range } = action.args;
        const { bytes, info } = await this.resolve(
          artifact,
          [
            "statement",
            "specification",
            "header",
            "sample",
            ...writable(this.s.role, this.s.job?.input?.policy?.engine === "hybrid"),
            "answer"
          ],
          16 * 1024 * 1024
        );
        const { text, truncated } = excerpt(bytes, range);
        if (action.args.summary) {
          const lines = text.split("\n");
          return {
            truncated: truncated || lines.length > 8 || lines.some(line => line.length > 96),
            measurements: { bytes: info.size, linesInRange: lines.length },
            diagnostics: [
              detail("DIGEST", artifact.digest),
              detail(
                "LINES",
                lines.slice(0, 8).map(line => line.slice(0, 96))
              )
            ]
          };
        }
        return {
          truncated,
          measurements: { bytes: info.size },
          diagnostics: [detail("DIGEST", artifact.digest), detail("EXCERPT", text)]
        };
      }
      default: {
        const { name, base, role } = action.args;
        const target = entries.find(item => item.name === name);
        if (
          !writable(this.s.role, this.s.job?.input?.policy?.engine === "hybrid").includes(role) ||
          (target ? target.role !== role : this.all.some(e => e.name === name))
        )
          deny();
        if ((target?.ref.digest ?? null) !== base) return conflict(target?.ref.digest ?? this.head);
        const content =
          action.name === "write_file"
            ? Buffer.from(action.args.content)
            : patchBytes((await this.resolve(target.ref, [role])).bytes, action.args.edits);
        if (
          target &&
          this.s.job?.input?.policy?.engine === "hybrid" &&
          content.equals((await this.resolve(target.ref, [role])).bytes)
        )
          throw new AiError("AI_UNCHANGED_PATCH");
        if (this.s.correction) {
          if (action.name !== "apply_patch" || this.s.correction.name !== name || base !== this.s.correction.ref.digest)
            deny();
          const removed = action.args.edits.reduce((sum, edit) => sum + edit.end - edit.start, 0);
          const inserted = action.args.edits.reduce((sum, edit) => sum + Buffer.byteLength(edit.text ?? ""), 0);
          if (removed >= target.size || removed + inserted > 32768) throw new AiError("AI_PATCH_REQUIRED");
        }
        const saved = await this.put(role, content, target ? [target.ref] : [], name, "model");
        if (this.s.correction) {
          return { changed: [saved], diagnostics: [detail("DRAFT_HEAD", this.head)] };
        }
        const workspace = await this.s.workspace.prepare(this.lease, this.head, [
          ...this.all.filter(e => e.name !== name),
          { name, ref: saved }
        ]);
        return { changed: [saved], workspace, diagnostics: [detail("DRAFT_HEAD", workspace.digest)] };
      }
    }
  }
  async propose(action: Action<"submit_artifacts" | "request_review">): Promise<Outcome> {
    if (action.name === "submit_artifacts" && action.args.manifest !== this.head) return conflict(this.head);
    const parents = action.name === "request_review" ? action.args.evidence : this.entries.map(e => e.ref);
    if (action.name === "request_review")
      await Promise.all(parents.map(handle => this.resolve(handle, ["report", "evidence", "build"], 1024 * 1024)));
    const draft = await this.s.artifacts.put(
      this.lease,
      {
        role: "proposal",
        origin: "model",
        name: `proposal.${this.s.id}`,
        parents,
        visibility: "holdout",
        expiresAt: null
      },
      Buffer.from(
        JSON.stringify({ version: 1, workspaceHead: this.head, view: aiContractDigest(this.entries), ...action })
      )
    );
    return { changed: [draft.ref], diagnostics: [{ code: "PROPOSED" }] };
  }
}
