import { performance } from "perf_hooks";

import { openRegularFile } from "../safeFile";

import { type Checker, parseTestlibMessage } from ".";

type Data = Buffer | { path: string };
type Result = ReturnType<typeof parseTestlibMessage>;
export const BUILTIN_BATCH = { bytes: 16384, items: 8, milliseconds: 3 } as const;

const part = (text: string) => (text.length <= 64 ? text : `${text.slice(0, 30)}...${text.slice(-31)}`);
const ordinal = (n: number) => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
const ok = (text: string) => parseTestlibMessage(`ok ${text}\n`);
const wrong = (text: string) => parseTestlibMessage(`wrong answer ${text}\n`);
const lengthError = (expected: number, actual: number, unit: string) =>
  wrong(
    `Output is ${actual < expected ? "shorter" : "longer"} than answer - expected ${expected} ${unit} but found ${actual} ${unit}`
  );

async function bounded(data: Data) {
  if (Buffer.isBuffer(data)) return data.length <= BUILTIN_BATCH.bytes ? data : null;
  const file = await openRegularFile(data.path);
  try {
    const { size } = await file.stat();
    if (size > BUILTIN_BATCH.bytes) return null;
    const bytes = Buffer.alloc(size + 1);
    const { bytesRead } = await file.read(bytes, 0, size + 1, 0);
    return bytesRead === size ? bytes.subarray(0, size) : null;
  } finally {
    await file.close();
  }
}

function binary(out: Buffer, ans: Buffer) {
  if (out.length !== ans.length) return lengthError(ans.length, out.length, "bytes");
  for (let i = 0; i < ans.length; i++)
    if (out[i] !== ans[i]) {
      // C++ char promotion depends on the worker's architecture.
      if (out[i] >= 128 || ans[i] >= 128) return null;
      const hex = (v: number) => (v ? `0x${v.toString(16).padStart(2, "0")}` : "0000");
      return wrong(`${ordinal(i + 1)} byte differ - expected: '${hex(ans[i])}', found: '${hex(out[i])}'`);
    }
  return ok(`${out.length} byte(s)`);
}

// Keep the grammar deliberately narrower than sscanf. The isolated parser
// owns malformed input and implementation-defined overflow diagnostics.
export function numberToken(token: string, integer: boolean) {
  if (integer) {
    if (token.length > 20 || !/^(?:0|-?[1-9][0-9]*)$/.test(token)) return null;
    const value = BigInt(token);
    return value < -9223372036854775808n || value > 9223372036854775807n ? null : value;
  }
  if (token.length > 64 || !/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(token)) return null;
  const value = Number(token);
  return Math.abs(value) <= 1e300 ? value : null;
}

export function near(expected: number, actual: number, epsilon: number) {
  const a = expected * (1 - epsilon);
  const b = expected * (1 + epsilon);
  return Math.abs(expected - actual) <= epsilon || (actual >= Math.min(a, b) && actual <= Math.max(a, b));
}

// printf("%.10f") uses round-to-nearest-even. toFixed rounds ties up.
function fixed(value: number) {
  const bits = Buffer.alloc(8);
  bits.writeDoubleBE(Math.abs(value));
  const word = bits.readBigUInt64BE();
  const radix = 2n ** 52n;
  const exponent = Number(word / radix);
  const mantissa = (word % radix) + (exponent ? radix : 0n);
  const shift = (exponent || 1) - 1075;
  const numerator = mantissa * 10000000000n * 2n ** BigInt(Math.max(shift, 0));
  const denominator = 2n ** BigInt(Math.max(-shift, 0));
  let scaled = numerator / denominator;
  const twice = (numerator % denominator) * 2n;
  if (twice > denominator || (twice === denominator && scaled % 2n)) scaled++;
  const digits = String(scaled).padStart(11, "0");
  return `${value < 0 || Object.is(value, -0) ? "-" : ""}${digits.slice(0, -10)}.${digits.slice(-10)}`;
}

export const floatEpsilon = (precision: number) => Number(`1e-${precision}`) + 1e-15;

function compare(out: Buffer, ans: Buffer, checker: Checker, deadline: number): Result | null {
  if (checker.type === "binary") return binary(out, ans);
  if (checker.type === "custom") return null;
  const text = [ans, out].map(bytes => bytes.toString("latin1"));
  // Leave testlib's encoding, BOM, control-byte and bare CR rules to testlib.
  if (text.some(s => /[^\t\r\n -~]/.test(s))) return null;
  const equal = (a: string, b: string) =>
    "caseSensitive" in checker && !checker.caseSensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (checker.type === "lines") {
    if (text.some(s => /\r(?!\n)/.test(s))) return null;
    const [answer, actual] = text.map(s => (s ? s.replace(/\n$/, "").split("\n") : []));
    const n = Math.max(answer.length, actual.length);
    let last = 0;
    let line = "";
    for (let i = 0; i < n; i++) {
      if (i % 64 === 0 && performance.now() > deadline) return null;
      const a = (answer[i] || "").trimEnd();
      const b = (actual[i] || "").trimEnd();
      if (!equal(a, b)) return wrong(`${ordinal(i + 1)} line differ - expected: '${part(a)}', found: '${part(b)}'`);
      if (a) {
        last = i + 1;
        line = a;
      }
    }
    return ok(last === 1 ? `single line: '${part(line)}'` : `${n} lines`);
  }
  const [answer, actual] = text.map(s => s.match(/[^ \t\r\n]+/g) || []);
  const n = Math.min(answer.length, actual.length);
  const integer = checker.type === "integers";
  if (
    checker.type === "floats" &&
    (!Number.isInteger(checker.precision) || checker.precision < 0 || checker.precision > 16)
  )
    return null;
  const epsilon = checker.type === "floats" ? floatEpsilon(checker.precision) : 0;
  for (let i = 0; i < Math.max(answer.length, actual.length); i++) {
    if (i % 64 === 0 && performance.now() > deadline) return null;
    if (checker.type === "tokens") {
      if (i >= actual.length) return wrong(`Output is shorter than answer at token ${i + 1}`);
      if (i >= answer.length) return wrong(`Output contains extra tokens after token ${i}`);
      if (!equal(answer[i], actual[i]))
        return wrong(`Token ${i + 1} differs - expected: '${part(answer[i])}', found: '${part(actual[i])}'`);
      continue;
    }
    const a = i < answer.length ? numberToken(answer[i], integer) : undefined;
    const b = i < actual.length ? numberToken(actual[i], integer) : undefined;
    if (a === null || b === null) return null;
    if (i < n && !(integer ? a === b : near(Number(a), Number(b), epsilon))) {
      const format = (v: number | bigint) => (integer ? String(v) : fixed(Number(v)));
      return wrong(`${ordinal(i + 1)} number differ - expected: '${format(a)}', found: '${format(b)}'`);
    }
  }
  if (answer.length !== actual.length) return lengthError(answer.length, actual.length, "elements");
  if (checker.type === "tokens") return ok(`${n} token(s)`);
  return ok(integer && n <= 5 ? `${n} number(s): "${part(answer.join(" "))}"` : `${n} numbers`);
}

/** One bounded slice per event-loop turn across all assignments. The caller
 * retains the original inputs for a fresh isolated comparison on any miss. */
const queue: ((deadline: number) => void)[] = [];
function drain() {
  const deadline = performance.now() + BUILTIN_BATCH.milliseconds;
  for (let i = 0; i < BUILTIN_BATCH.items && queue.length && performance.now() < deadline; i++) queue.shift()(deadline);
  if (queue.length) setImmediate(drain);
}

export async function compareBuiltin(
  actual: Data,
  expected: Data,
  checker: Checker,
  isolated: () => Promise<Result>,
  inProcess: () => void
): Promise<Result> {
  let out: Buffer;
  let ans: Buffer;
  try {
    out = await bounded(actual);
    if (out) ans = await bounded(expected);
  } catch {
    return await isolated();
  }
  if (!out || !ans) return await isolated();
  const result = await new Promise<Result | null>(resolve => {
    if (!queue.length) setImmediate(drain);
    queue.push(deadline => {
      try {
        resolve(compare(out, ans, checker, deadline));
      } catch {
        resolve(null);
      }
    });
  });
  if (!result) return await isolated();
  inProcess();
  return result;
}
