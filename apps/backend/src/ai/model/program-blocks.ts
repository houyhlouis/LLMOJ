import { invalid, object, parseJson } from "./validation";

const headers =
  "algorithm array charconv cstdlib fstream functional iostream limits map numeric queue random set string tuple vector";
const cpp = `${headers
  .split(" ")
  .map(name => `#include <${name}>\n`)
  .join("")}using namespace std;\nusing ll = long long;\n`;
const main = "\nint main(int argc, char **argv) {\n    ios::sync_with_stdio(false);\n    cin.tie(nullptr);\n    ";

// Optional token reader for integer validators. Domain checks, cross-field
// constraints and subtask bounds remain part of the supplied body.
const integers = `
void ensure(bool valid) {
    if (!valid) {
        cerr << "Invalid input" << endl;
        exit(1);
    }
}
ll readNumber(ll lo, ll hi) {
    string token;
    ensure(bool(cin >> token));
    const char *start = token.data(), *end = start + token.size();
    if (*start == '+') {
        ++start;
        ensure(start != end && *start != '-');
    }
    ll value;
    auto parsed = from_chars(start, end, value);
    ensure(parsed.ec == errc() && parsed.ptr == end && lo <= value && value <= hi);
    return value;
}`;

export const blockInstructions = `\nFor submit_artifacts prefer plain C++ blocks. Put a tag instead of each file's code in the JSON, then append one block per file in order, each preceded by a line @@. Finish with a line @@end. @raw means full source, @cpp prepends ${headers} and using namespace std; using ll=long long; @main adds int main(int argc,char **argv) with fast streams around the body. @gen is @main with testlib.h first. @ints for a token validator adds subtask from argv[1], ensure(bool), ll readNumber(ll lo,ll hi) inclusive with optional sign, and checks EOF after the body.`;

export const sourceTag = (code: string) => /^@(raw|cpp|ints|main|gen)$/.test(code.trim());

// Only source fields can refer to blocks. The expanded action still goes
// through the ordinary tool parser, including the full source byte limit.
export function programAction(text: string) {
  const delimiter = "\n@@\n";
  const start = text.indexOf(delimiter);
  const action = object(parseJson(start < 0 ? text : text.slice(0, start)));
  if (start < 0 && action.name !== "submit_artifacts") return action;
  if (action.type !== "tool" || action.name !== "submit_artifacts") invalid();
  const { files } = object(action.args);
  if (start < 0 && files === undefined) return action;
  const entries = Array.isArray(files)
    ? files.map(value => [object(value), "code"] as const)
    : Object.keys(object(files)).map(name => [object(files), name] as const);
  if (start < 0) {
    for (const [file, key] of entries) {
      const code = file[key];
      if (typeof code === "string" && sourceTag(code)) invalid();
    }
    return action;
  }
  const end = text.trimEnd();
  if (!entries.length || entries.length > 8 || !end.endsWith("\n@@end")) invalid();
  const blocks = end.slice(start + delimiter.length, -6).split(delimiter, entries.length + 1);
  if (blocks.length !== entries.length) invalid();
  for (const [i, [file, key]] of entries.entries()) {
    const tag = file[key];
    const code = blocks[i];
    if (!code.trim() || /^@@(?:end)?$/m.test(code)) invalid();
    if (tag === "@raw") file[key] = code;
    else if (tag === "@cpp") file[key] = cpp + code;
    else if (tag === "@ints" && (key === "validator" || (key === "code" && file.name === "validator")))
      file[key] = `${cpp + integers + main}const int subtask = argc > 1 ? atoi(argv[1]) : 0;\n    ${
        code
      }\n    cin >> ws;\n    ensure(cin.eof());\n    return 0;\n}\n`;
    else if (tag === "@main" || tag === "@gen")
      file[key] = `${(tag === "@gen" ? '#include "testlib.h"\n' : "") + cpp + main + code}\n    return 0;\n}\n`;
    else invalid();
  }
  return action;
}
