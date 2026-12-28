export interface CompilerInputs {
  extraSourceFiles?: Record<string, unknown>;
  graderCode?: string;
  privateProgram?: boolean;
}

// GCC can put a header's tokens in a diagnostic attributed to main.cpp,
// including a macro expansion with no accompanying note. Never try to
// redact individual identifiers when private inputs were available.
function category(message: string) {
  if (/macro expansion|expansion of macro|expanded from macro/i.test(message)) return "macro expansion";
  if (/undefined reference|undefined symbol/i.test(message)) return "undefined reference";
  if (/no matching function/i.test(message)) return "no matching function";
  if (/template instantiation|instantiation of|required from|requested here/i.test(message))
    return "template instantiation";
  if (/undeclared|not declared/i.test(message)) return "undeclared identifier";
  if (/static assertion/i.test(message)) return "static assertion";
  if (/#error|preprocessor error/i.test(message)) return "preprocessor error";
  if (/syntax error|expected /i.test(message)) return "syntax error";
  return "compilation error";
}

/** Only main.cpp belongs to this author. No filenames, quotations or compiler
 * prose from another translation unit, including through an include trace. */
export function aiCompilerDiagnostic(raw: string, inputs: CompilerInputs = {}) {
  if (inputs.privateProgram) return "Compilation error in a private program of the problem";
  const text = raw
    .slice(0, 65536)
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .trim();
  const own: string[] = [];
  const locations = new Set<string>();
  let external = !!inputs.graderCode || !!Object.keys(inputs.extraSourceFiles || {}).length;
  for (const line of text.split(/\r?\n/)) {
    const match = /(?:^|[\s/])(main\.cpp:[1-9]\d{0,5}(?::\d{1,6})?)\b/.exec(line);
    if (match) {
      if (locations.size < 4) locations.add(match[1]);
      const message = /^:\s*((?:fatal )?error|warning|note):\s*(.+)$/.exec(line.slice(match.index + match[0].length));
      if (message) own.push(`${match[1]}: ${message[1]}: ${message[2]}`);
    }
    if (
      /private (?:header|program) of the problem|included from|expansion of macro|expanded from macro|\.(?:h|hpp|hh|hxx|inc):\d/i.test(
        line
      ) ||
      (!match && /:\d+(?::\d+)?:\s*(?:fatal error|error|note|warning):/.test(line))
    )
      external = true;
  }
  if (external) {
    const location = locations.size ? `${[...locations].join(", ")}: ` : "";
    return `${location}${category(text)} involving a private header of the problem`;
  }
  // Some compilers return only a standalone error message.
  return (own.length ? own.join("\n") : text.split(/\r?\n/, 1)[0]).slice(0, 12000);
}
