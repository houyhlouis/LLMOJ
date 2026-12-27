/** A bounded, validator-relative closure. This says nothing about disconnected grammars. */
// The full printable neighbourhood of counted binary arrays through length
// three needs over 3,000 distinct validations, including the count itself.
export const AI_DOMAIN_LIMIT = { validations: 4096, members: 1000, bytes: 4096, tokens: 128 } as const;

export interface AiDomainProof {
  method: "validator-neighbours-v1";
  draws: number;
  distinct: number;
  neighbours: number;
  bound: typeof AI_DOMAIN_LIMIT;
}

export interface AiFiniteDomain {
  subtask: number;
  inputs: string[];
  proof?: AiDomainProof;
}

export function validDomain(domain: AiFiniteDomain) {
  const proof = domain?.proof;
  return (
    domain &&
    Object.keys(domain).every(k => ["inputs", "subtask", "proof"].includes(k)) &&
    Number.isSafeInteger(domain.subtask) &&
    domain.subtask > 0 &&
    domain.subtask <= 1000 &&
    Array.isArray(domain.inputs) &&
    domain.inputs.length > 0 &&
    domain.inputs.length <= AI_DOMAIN_LIMIT.members &&
    domain.inputs.every(input => typeof input === "string" && Buffer.byteLength(input) <= AI_DOMAIN_LIMIT.bytes) &&
    new Set(domain.inputs).size === domain.inputs.length &&
    (proof === undefined ||
      (proof?.method === "validator-neighbours-v1" &&
        Object.keys(proof).length === 5 &&
        !!proof.bound &&
        Object.keys(proof.bound).length === Object.keys(AI_DOMAIN_LIMIT).length &&
        Number.isSafeInteger(proof.draws) &&
        proof.draws >= domain.inputs.length &&
        proof.draws <= 100000 &&
        proof.distinct === domain.inputs.length &&
        Number.isSafeInteger(proof.neighbours) &&
        proof.neighbours >= 0 &&
        proof.neighbours + proof.distinct <= AI_DOMAIN_LIMIT.validations &&
        Object.entries(AI_DOMAIN_LIMIT).every(([k, v]) => proof.bound?.[k as keyof typeof AI_DOMAIN_LIMIT] === v)))
  );
}

/** Preserve the original layout. Probe adjacent values, extrema, short words
 * and counted lists. Never silently truncate a neighbourhood. */
export function* domainNeighbours(input: string): Generator<string, boolean> {
  const fields = [...input.matchAll(/\S+/g)];
  if (!fields.length) {
    for (const token of ["0", "1", "-1", "a"]) yield token + input;
    return true;
  }
  if (fields.length > AI_DOMAIN_LIMIT.tokens) return false;
  const values = fields.map(match => match[0]);
  const integers = values.filter(value => /^-?\d+$/.test(value)).map(Number);
  if (!integers.every(Number.isSafeInteger)) return false;
  for (const [i, field] of fields.entries()) {
    const word = field[0];
    const left = input.slice(0, field.index);
    const right = input.slice(field.index + word.length);
    if (/^-?\d+$/.test(word)) {
      const n = Number(word);
      for (const next of new Set([n - 1, n + 1, 0, 1, -1, ...integers])) {
        if (next === n) continue;
        if (!Number.isSafeInteger(next)) return false;
        yield left + String(next) + right;
        if (next >= 0 && !word.startsWith("-") && String(next).length < word.length)
          yield left + String(next).padStart(word.length, "0") + right;
      }
      if (n > 0 && n === fields.length - i - 1) {
        const start = fields[i + 1].index;
        const delimiter = input.slice(field.index + word.length, start);
        const split = n > 1 ? input.slice(start + values[i + 1].length, fields[i + 2].index) : " ";
        const suffix = input.slice(fields[fields.length - 1].index + values[values.length - 1].length);
        const items = values.slice(i + 1);
        for (const [j, value] of items.entries()) {
          const others = items.slice();
          others.splice(j, 1);
          yield left + (n - 1) + (others.length ? delimiter + others.join(split) : "") + suffix;
          const repeated = items.slice();
          repeated.splice(j, 0, value);
          yield left + (n + 1) + delimiter + repeated.join(split) + suffix;
        }
      }
      if (n === 0 && i === fields.length - 1) {
        for (const separator of [" ", "\n"]) yield `${left}1${separator}0${right}`;
      }
    }
    // A numeric-looking word can be a fixed-width string in any alphabet.
    // Probe every printable non-whitespace ASCII byte at every position.
    if (!/^[!-~]{1,32}$/.test(word)) return false;
    for (let j = 0; j < word.length; j++) {
      const prefix = left + word.slice(0, j);
      const suffix = word.slice(j + 1) + right;
      for (let code = 33; code <= 126; code++)
        if (word.charCodeAt(j) !== code) yield prefix + String.fromCharCode(code) + suffix;
      yield prefix + suffix;
      yield prefix + word[j] + word[j] + suffix;
    }
  }
  return true;
}

/** The judge and the receipt reader traverse the same unique probes in order. */
export function* closureProbes(members: string[]): Generator<string, boolean> {
  const seen = new Set(members);
  for (const member of members) {
    const iterator = domainNeighbours(member);
    for (;;) {
      const step = iterator.next();
      if (step.done === true) {
        if (!step.value) return false;
        break;
      }
      const input = step.value;
      if (seen.has(input)) continue;
      if (seen.size >= AI_DOMAIN_LIMIT.validations || Buffer.byteLength(input) > AI_DOMAIN_LIMIT.bytes) return false;
      seen.add(input);
      yield input;
    }
  }
  return true;
}
