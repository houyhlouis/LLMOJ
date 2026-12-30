import { createHash } from "crypto";

import {
  AI_DEVELOPMENT_BYTES,
  AI_DOMAIN_LIMIT,
  closureProbes,
  type AiDevelopmentInput,
  type AiCheck,
  type AiFiniteDomain
} from "@libreoj/judge-protocol";

import { describe } from "./aiFailure";
import type { Request } from "./aiRunner";

const digest = (input: Buffer) => createHash("sha256").update(input).digest("hex");

/** An index selects a family. Only the actual bytes can establish independence. */
export class AiCohorts {
  readonly exhaustive = new Map<number, string[]>();
  private readonly excluded: Set<string>;
  private readonly differential = new Set<string>();
  private readonly draws = new Map<number, { count: number; inputs: Set<string>; overflow: boolean }>();
  private readonly retired: Set<string>;

  constructor(request: Request) {
    this.retired = new Set(request.holdoutExclusion?.retired);
    this.excluded = new Set([...this.retired, ...(request.verification?.exclude || [])]);
    for (const { subtask, inputs } of request.verification?.exhaustive || []) {
      const cases = request.cases.filter(test => test.subtask === subtask);
      if (inputs.length !== cases.length || cases.some((test, index) => test.seed !== index + 1))
        throw new Error("Incomplete finite domain");
      for (const input of inputs) {
        const hash = digest(Buffer.from(input));
        if (this.retired.has(hash)) throw new Error("A retired case cannot supply exhaustive coverage");
        this.excluded.add(hash);
      }
      this.exhaustive.set(subtask, inputs);
    }
    for (const { subtask, input } of request.verification?.development || [])
      if (!this.exhaustive.has(subtask) && !this.retired.has(digest(Buffer.from(input))))
        this.draw(subtask, Buffer.from(input));
  }

  development(checks: AiCheck[]): AiDevelopmentInput[] {
    const passed = new Set(
      checks
        .filter(c => c.phase === "differential" && c.role === "validator" && c.outcome === "pass")
        .map(c => `${c.args[0]}:${c.input}`)
    );
    const result: AiDevelopmentInput[] = [];
    let size = 2;
    for (const [subtask, { inputs, overflow }] of this.draws) {
      if (overflow) continue;
      for (const input of inputs) {
        if (!passed.has(`${subtask}:${digest(Buffer.from(input))}`)) continue;
        const member = { subtask, input };
        size += Buffer.byteLength(JSON.stringify(member)) + 1;
        if (size > AI_DEVELOPMENT_BYTES || result.length === 1000) return result;
        result.push(member);
      }
    }
    return result;
  }

  sample(hash: string) {
    this.excluded.add(hash);
  }

  accept(input: Buffer, phase: AiCheck["phase"]) {
    const hash = digest(input);
    if (this.retired.has(hash)) return false;
    if (phase === "differential") {
      if (this.differential.has(hash)) return false;
      this.differential.add(hash);
    } else if (phase !== "boundary" && this.excluded.has(hash)) return false;
    // Keep all previous draws excluded, including a witness that has since been replaced.
    this.excluded.add(hash);
    return true;
  }

  draw(subtask: number, input: Buffer) {
    let seen = this.draws.get(subtask);
    if (!seen) {
      seen = { count: 0, inputs: new Set(), overflow: false };
      this.draws.set(subtask, seen);
    }
    seen.count++;
    if (input.length > AI_DOMAIN_LIMIT.bytes || seen.overflow) seen.overflow = true;
    else {
      const text = input.toString();
      seen.inputs.add(text);
      if (!Buffer.from(text).equals(input) || seen.inputs.size > AI_DOMAIN_LIMIT.members) seen.overflow = true;
    }
  }

  async discover(
    role: string,
    subtask: number,
    validate: (input: Buffer) => Promise<boolean>
  ): Promise<AiFiniteDomain> {
    const { count, inputs, overflow } = this.draws.get(subtask);
    const context = `Subtask ${subtask}, ${inputs.size} distinct inputs in ${count} draws`;
    const bounded = (): never => {
      throw describe(
        new Error(
          `${context}. Could not establish a distinct legal input set within the validator exploration bound (${AI_DOMAIN_LIMIT.validations} runs, ${AI_DOMAIN_LIMIT.members} members, ${AI_DOMAIN_LIMIT.bytes} bytes, ${AI_DOMAIN_LIMIT.tokens} tokens per input).`
        ),
        {
          kind: "insufficient_case_capacity",
          role,
          subtask,
          subject: context,
          caseOrigin: "protected_holdout",
          classification: "hidden-test"
        }
      );
    };
    if (overflow || !inputs.size) bounded();
    const members = [...inputs];
    // Revalidate even excluded seeds. A sample or a draw from another
    // subtask is not a legality receipt under this subtask's arguments.
    for (const text of members) {
      const input = Buffer.from(text);
      if (this.retired.has(digest(input))) bounded();
      // eslint-disable-next-line no-await-in-loop -- Stop at the first illegal draw.
      if (!(await validate(input)))
        throw describe(new Error(`${context}. Generator output rejected by the validator`), {
          kind: "validator_rejection",
          role: "validator",
          subtask,
          data: { input }
        });
    }
    let neighbours = 0;
    const probes = closureProbes(members);
    for (;;) {
      const next = probes.next();
      if (next.done === true) {
        if (!next.value) bounded();
        break;
      }
      neighbours++;
      const input = Buffer.from(next.value);
      // eslint-disable-next-line no-await-in-loop -- Each accepted input extends the frontier.
      if (await validate(input)) {
        if (members.length >= AI_DOMAIN_LIMIT.members || this.retired.has(digest(input))) bounded();
        members.push(next.value);
      }
    }
    if (members.length > inputs.size) {
      const input = Buffer.from(members[inputs.size]);
      const message = `${context}. Generator too narrow. One legal input it never made is ${JSON.stringify(input.toString())}`;
      throw describe(new Error(message), {
        kind: "generator_too_narrow",
        role,
        subtask,
        subject: context,
        data: { input },
        caseOrigin: "protected_holdout"
      });
    }
    return {
      subtask,
      inputs: members,
      proof: {
        method: "validator-neighbours-v1",
        draws: count,
        distinct: inputs.size,
        neighbours,
        bound: AI_DOMAIN_LIMIT
      }
    };
  }
}
