// Independent evaluation of the published bytes. These limits come from the
// original statements. No workflow code or generated validator is loaded.
const series = new Map([
  ["ledger", [150000, -100000000, 100000000]],
  ["pairs", [150000, 0, 1000000]],
  ["weave", [150000, 1, 1000000]],
  ["cairns", [65, 0, 100000000]],
  ["signal", [150000, 0, 1000000000]],
  ["summit", [150000, -100000000, 100000000]]
]);

const invalid = Symbol("invalid input");
const whitespace = byte => byte === 32 || (byte >= 9 && byte <= 13);

// Parsing bytes directly avoids Unicode substitutions, split arrays and
// permissive number conversions on arbitrarily long tokens.
function reader(bytes) {
  let at = 0;
  function end() {
    while (whitespace(bytes[at])) at++;
    return at === bytes.length;
  }
  function read(low, high) {
    if (end()) throw invalid;
    const negative = bytes[at] === 45;
    if (negative || bytes[at] === 43) at++;
    const first = at;
    const bound = Math.max(Math.abs(low), Math.abs(high));
    let value = 0;
    while (bytes[at] >= 48 && bytes[at] <= 57) {
      value = value * 10 + bytes[at++] - 48;
      if (value > bound) throw invalid;
    }
    if (at === first || (at < bytes.length && !whitespace(bytes[at]))) throw invalid;
    if (negative) value = -value;
    if (value < low || value > high) throw invalid;
    return value;
  }
  return { read, end };
}

export function validateInput(id, bytes, subtask = 0) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected input bytes");
  if (!Number.isInteger(subtask) || subtask < 0 || subtask > (id === "interval" ? 2 : 1)) return false;
  const { read, end } = reader(bytes);
  try {
    if (series.has(id)) {
      const [limit, low, high] = series.get(id);
      const n = read(1, limit);
      for (let i = 0; i < n; i++) read(low, high);
    } else if (id === "interval") {
      const bound = subtask === 1 ? 10000 : 1e12;
      const left = read(0, bound);
      read(left, bound);
      read(1, bound);
    } else if (id === "transit") {
      const n = read(2, 100000);
      const m = read(0, 100000);
      for (let i = 0; i < m; i++) {
        if (read(1, n) === read(1, n)) return false;
        read(1, 1000000);
      }
    } else if (id === "ferry") {
      const n = read(1, 100000);
      read(1, n);
      for (let i = 0; i < n; i++) read(1, 100000000);
    } else if (id === "reservoir") {
      const n = read(1, 120000);
      const q = read(1, 120000);
      let queries = 0;
      for (let i = 0; i < q; i++) {
        const op = read(1, 2);
        const index = read(1, n);
        if (op === 1) read(1, 1000000);
        else {
          read(index, n);
          queries++;
        }
      }
      if (!queries) return false;
    } else if (id === "lantern") {
      const n = read(1, 1000000000);
      read(1, n);
    } else if (id === "relay") {
      const mask = read(0, 2 ** 30 - 1);
      if (mask.toString(2).replaceAll("0", "").length !== 15) return false;
    } else throw new Error("UNKNOWN_INPUT_SPECIFICATION");
    return end();
  } catch (error) {
    if (error !== invalid) throw error;
    return false;
  }
}
