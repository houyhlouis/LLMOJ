const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const ts = require("typescript");
const { aiContractDigest } = require("@libreoj/judge-protocol");
require("reflect-metadata");
require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2019,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true
      }
    }).outputText,
    filename
  );

const { pages, structured, original } = require("./url-import/fixtures/pages.cjs");
const { URL_JUDGES, UrlImportError } = require("./url-import/types.ts");
const { admitUrl } = require("./url-import/admission.ts");
const { readProblemPage } = require("./url-import/page.ts");
const { statementDigest } = require("./url-import/statement.ts");
const { ImportNodes } = require("./graph/import-nodes.ts");
const { canonicalizeAiEditorStatement } = require("./ai-editor-template.ts");
const { atcoder, codeforces, luogu, qoj, uoj } = pages;
const now = new Date("2026-01-02T03:04:05Z");
const parse = (page, html = page.html) => readProblemPage(admitUrl(page.url, URL_JUDGES), html, now);
const normalized = statement =>
  Object.create(ImportNodes.prototype).normalizeStatement(structuredClone(statement), true);
function refuse(action, code, reason, sample) {
  assert.throws(action, error => {
    assert.ok(error instanceof UrlImportError);
    assert.deepEqual([error.code, error.reason, error.sample], [code, reason, sample]);
    assert.equal(error.message, code);
    assert.doesNotMatch(JSON.stringify(error), /https?:|private|<script/i);
    return true;
  });
}
function bad(page, html, reason, sample) {
  assert.notEqual(page.html, html);
  const incomplete = [
    "title",
    "description",
    "input_format",
    "output_format",
    "samples",
    "sample_input",
    "sample_output",
    "sample_pairing",
    "time_limit",
    "memory_limit",
    "truncated",
    "unknown_content"
  ];
  const code =
    reason === "identity"
      ? "URL_ID_MISMATCH"
      : reason === "missing"
        ? "URL_NOT_FOUND"
        : ["sign_in", "blocked", "restricted"].includes(reason)
          ? "URL_ACCESS_DENIED"
          : incomplete.includes(reason)
            ? "URL_INCOMPLETE"
            : "URL_FORMAT_UNSUPPORTED";
  refuse(() => parse(page, html), code, reason, sample);
}
test("admission accepts only direct paths and keeps the requested contest scope, language and full index", () => {
  const aliases = [
    ["https://CODEFORCES.COM:443/contest/8/problem/b1/", "8/B1", "https://codeforces.com/contest/8/problem/B1"],
    ["https://codeforces.com/problemset/problem/8/B2", "8/B2"],
    ["https://qoj.ac/problem/42", "42"],
    ["https://atcoder.jp/contests/test-1/tasks/test_a?lang=en", "test-1/test_a"],
    ["https://www.luogu.com.cn/problem/CF21A", "CF21A"]
  ];
  for (const [link, key, canonical = link] of aliases) {
    const target = admitUrl(link, URL_JUDGES);
    assert.equal(target.problemKey, key);
    assert.equal(target.canonicalUrl, canonical);
    assert.equal(target.request, canonical);
  }
  for (const [reason, links] of Object.entries({
    link: [
      "http://uoj.ac/problem/2",
      "https://name@uoj.ac/problem/2",
      "https://uoj.ac:444/problem/2",
      "https://uoj.ac/problem/2#comments",
      "https://uoj.ac/problem/%32",
      "https://uoj.ac\\problem/2",
      " " + uoj.url,
      "x".repeat(2049)
    ],
    host: ["https://private.test/problem/2", "https://127.0.0.1/problem/2", "https://uoj.ac.example.org/problem/2"],
    path: [
      uoj.url + "/..",
      uoj.url + "/statistics",
      luogu.url + "&x=2",
      atcoder.url + "?lang=",
      atcoder.url + "/editorial",
      "https://codeforces.com/gym/1/problem/A",
      "https://qoj.ac/contest/2/problem/1",
      "https://qoj.ac/problem/0",
      "https://uoj.ac/problem/../problem/1"
    ]
  }))
    for (const link of links) refuse(() => admitUrl(link, URL_JUDGES), "URL_UNSUPPORTED", reason);
  refuse(() => admitUrl(uoj.url, ["qoj"]), "URL_UNSUPPORTED", "judge_disabled");
});
for (const [judge, page] of Object.entries(pages)) {
  test(judge + " retains the complete structured statement through draft normalization", () => {
    const material = parse(page);
    assert.deepEqual(material, {
      version: 1,
      judge,
      problemKey: page.key,
      canonicalUrl: page.url,
      parserVersion: judge + "/2",
      retrievedAt: now.toISOString(),
      resourceLabels: { time: page.time, memory: page.memory },
      sourceTags: page.tags || [],
      statement: page.expected,
      statementDigest: aiContractDigest(page.expected)
    });
    const draft = normalized(material.statement);
    assert.deepEqual(draft, page.expected);
    assert.deepEqual(canonicalizeAiEditorStatement(draft).samples, page.expected.samples);
    assert.equal(statementDigest(draft), material.statementDigest);
    draft.samples[0].inputData += " ";
    assert.notEqual(statementDigest(draft), material.statementDigest);
  });
  test(judge + " refuses missing rules, changed identity, unrecognized blocks and truncated pages", () => {
    bad(page, page.html.replace(page.remove, ""), page.reason);
    bad(page, page.html.replace(...page.badId), "identity");
    bad(page, page.html.replace(...page.extra), "unknown_content");
    bad(page, page.html.slice(0, -24), "truncated");
    bad(
      page,
      page.html.replace(/<link rel="canonical".*?>/, "<meta property='og:url' content='https://private.invalid/'>"),
      "identity"
    );
  });
  test(judge + " checks access pages even on success responses", () => {
    bad(page, "<title>Just a moment...</title><script>private</script>", "blocked");
    bad(page, '<form action="/login"><input type="password"></form>', "sign_in");
    bad(page, "<h1>404 Problem not found</h1>", "missing");
    bad(page, '<div id="challenge-form"></div>' + page.html, "blocked");
    bad(page, "<title>Forbidden</title>", "blocked");
    bad(page, "<h1>Contest is private</h1>", "restricted");
    bad(page, "<title>503 Service Unavailable</title>", "missing");
  });
}
test("a matching title alone cannot identify a problem", () => {
  bad(qoj, qoj.html.replace(/<link [^>]*>/, ""), "identity");
  bad(uoj, uoj.html.replace(/<link [^>]*>|<a href="\/problem\/392\/statistics">统计<\/a>/g, ""), "identity");
  bad(atcoder, atcoder.html.replace(/<link [^>]*>|<a class="btn".*?<\/a>/g, ""), "identity");
  bad(codeforces, codeforces.html.replace(/<link [^>]*>|data-contest-id="981"/g, ""), "identity");
  bad(luogu, structured({ pid: "P42007" }), "identity");
  bad(codeforces, codeforces.html.replace("B2. Beads", "B1. Beads"), "identity");
});
test("language selection rejects duplicates, unsupported originals and unverified translations", () => {
  bad(atcoder, atcoder.html.replace("lang-en", "lang-ja"), "language");
  bad(atcoder, atcoder.html.replace("lang-ja", "lang-en"), "language");
  bad(atcoder, atcoder.html.replace("<h3>Input</h3>", "<h3>输入格式</h3>"), "language");
  bad(luogu, structured({ contenu: { ...original, locale: "ja" } }), "language");
  bad(codeforces, codeforces.html.replace('lang="en"', 'lang="ru"'), "language");
  bad(qoj, qoj.html.replace("<article", '<div class="alert">AI translated statement</div><article'), "translated");
  bad(qoj, qoj.html.replace('uoj-article" lang="en', 'uoj-article" lang="zh-CN'), "language");
  bad(qoj, qoj.html.replace("<article", '<a href="/task.pdf">PDF</a><article'), "pdf");
  bad(uoj, uoj.html.replace('id="tab-statement"', 'id="something-else"'), "layout");
});
test("sample pairing is checked before the editor can fill holes", () => {
  bad(atcoder, atcoder.html.replace("<pre>6</pre>", ""), "sample_output", 2);
  bad(atcoder, atcoder.html.replace("<pre>4 2<br>3</pre>", ""), "sample_input", 2);
  bad(atcoder, atcoder.html.replace("Sample Input 2", "Sample Input 1"), "sample_pairing", 2);
  bad(atcoder, atcoder.html.replace("Sample Output 1", "Sample Output 2"), "sample_pairing", 1);
  bad(atcoder, atcoder.html.replace("Sample Output 2", "Sample Output"), "sample_pairing", 2);
  bad(atcoder, atcoder.html.replace("<pre>6</pre>", "<pre>6</pre><pre>6</pre>"), "sample_pairing", 2);
  bad(atcoder, atcoder.html.replace(/<section><h3>Sample Output 2.*?<\/section>/, ""), "sample_output", 2);
  bad(uoj, uoj.html.replace(/<h4>input<\/h4>[^]*?<\/pre>/, ""), "sample_input", 1);
  bad(codeforces, codeforces.html.replace("<pre></pre>", ""), "sample_output", 2);
  bad(
    codeforces,
    codeforces.html.replace('<div class="sample-test">', '<div class="sample-test"></div><div class="sample-test">'),
    "sample_input",
    1
  );
  bad(
    codeforces,
    codeforces.html.replace('</div><div class="test-example-line"></div>', "</div>stray"),
    "sample_pairing",
    1
  );
  bad(luogu, structured({ samples: [["1", "2"], ["3"]] }), "sample_output", 2);
  assert.deepEqual(parse(luogu, structured({ samples: [] })).review.missing,["samples"]);
  bad(luogu, structured({ samples: [[null, "2"]] }), "sample_input", 1);
  bad(luogu, structured({ samples: Array.from({ length: 101 }, () => ["1", "2"]) }), "size");
  bad(luogu, structured({ samples: [["a".repeat(1000000), "2"]] }), "size");
});
test("HTML samples lose only the leading layout LF and decode each entity once", () => {
  const bytes = "\n a\t  &lt;\n\n\n  b \n";
  const html = atcoder.html.replace("<pre>6</pre>", "<pre>\r\n\r\n a\t  &amp;lt;<br>\n<br>  b \r\n</pre>");
  assert.equal(parse(atcoder, html).statement.samples[1].outputData, bytes);
  const pair = ["\r\n &amp; ", "\n"];
  assert.deepEqual(parse(luogu, structured({ samples: [pair] })).statement.samples, [
    { inputData: pair[0], outputData: pair[1] }
  ]);
});
test("resource labels retain their original spelling and never default or round conflicting limits", () => {
  bad(atcoder, atcoder.html.replace("Time Limit: 2 sec / ", ""), "time_limit");
  bad(uoj, uoj.html.replace(/<p><strong>空间限制.*?<\/p>/, ""), "memory_limit");
  bad(atcoder, atcoder.html.replace("2 sec", "2"), "limits");
  bad(atcoder, atcoder.html.replace("2 sec", "61 seconds"), "limits");
  bad(atcoder, atcoder.html.replace("2 sec", "1.2345 seconds"), "limits");
  bad(atcoder, atcoder.html.replace("2 sec", "2 sec / Time Limit: 1 sec"), "limits");
  bad(qoj, qoj.html.replace("1 GiB", "5 GiB"), "limits");
  assert.deepEqual(parse(luogu, structured({limits:{time:[400,500],memory:[2048,2048]}})).review.limits.map(x=>x.timeMs),[400,500]);
  assert.deepEqual(parse(luogu, structured({limits:{time:[500,500],memory:[2048,4096]}})).review.limits.map(x=>x.memoryMiB),[2,4]);
  bad(luogu, structured({limits:{time:[500,99999],memory:[2048,2048]}}),"limits");
  bad(luogu, structured({ limits: { time: [500] } }), "memory_limit");
});
test("named files need consistent, explicit labels", () => {
  bad(codeforces, codeforces.html.replace("beads.in", "standard input"), "file_io");
  bad(codeforces, codeforces.html.replace("beads.out", "beads.in"), "file_io");
  bad(codeforces, codeforces.html.replace("beads.out", "../beads.out"), "file_io");
  bad(codeforces, codeforces.html.replace("Write the string.", "Write to standard output."), "file_io");
  const io = parse(
    atcoder,
    atcoder.html
      .replace("From standard input:", "Input file: tracks.in")
      .replace("Print the count.", "Output file: tracks.out")
  ).statement.judgeInfo.fileIo;
  assert.deepEqual(io, { inputFilename: "tracks.in", outputFilename: "tracks.out" });
});
test("ambiguous protocols stop, explicit protocols keep the public dialogue out of hidden test data", () => {
  const html = description => atcoder.html.replace("Count tracks", description + " Count tracks");
  for (const description of [
    "Flush after each query.",
    "This is a communication problem.",
    "The judge returns your score."
  ]) {
    bad(atcoder, html(description), "type");
  }
  bad(atcoder, html("This is an output-only problem."), "answer_only");
  const interactive = parse(
    atcoder,
    html("This is an interactive problem. Flush each query and read the reply.")
  ).statement;
  assert.equal(interactive.problemType, "Interaction");
  assert.ok(!("protocolSampleIndices" in interactive));
  assert.deepEqual(interactive.samples, atcoder.expected.samples);
  const communication = parse(atcoder, html("This is a communication problem. Your program is run twice.")).statement;
  assert.equal(communication.problemType, "Communication");
  assert.equal(communication.communicationMode, "run-twice");
  const grader = parse(
    atcoder,
    html(
      "This is a communication problem. The grader calls <code>int Alice(int a)</code> and <code>void Bob(int a)</code>."
    )
  ).statement;
  assert.equal(grader.communicationMode, "grader");
  assert.match(grader.localizedContents[0].contentSections[1].text, /int Alice\(int a\)/);
});
test("unrepresentable formulae, tables, diagrams and required downloads stop preview", () => {
  const insert = element => qoj.html.replace("sheets.", () => element + " sheets.");
  bad(qoj, insert("<var></var>"), "formula");
  bad(qoj, insert("$$$unfinished"), "formula");
  bad(qoj, qoj.html.replace("application/x-tex", "other"), "formula");
  bad(qoj, insert("<span class='MathJax'>rendered</span>"), "formula");
  bad(qoj, insert("<img src='https://private.invalid/'>"), "image");
  bad(qoj, insert("<iframe src='task.pdf'></iframe>"), "pdf");
  bad(qoj, insert("<a href='grader.zip'>Source</a>"), "attachment");
  bad(qoj, qoj.html.replace('rowspan="2"', 'rowspan="3"'), "table");
  bad(qoj, qoj.html.replace('rowspan="2"', 'colspan="70"'), "table");
  bad(uoj, uoj.html.replace("样例数据下载", "评测库下载"), "attachment");
  assert.deepEqual(parse(luogu,structured({attachments:[{name:"archive",url:"https://private.invalid"}]})).review,{attachments:["archive"]});
  bad(luogu, structured({ contenu: { ...original, description: "![图](https://private.invalid/)" } }), "image");
  bad(luogu, structured({ contenu: { ...original, hint: undefined } }), "truncated");
});
test("original sources are retained once, with code and only safe links", () => {
  const html = qoj.html
    .replace(
      "sheets.",
      () => `sheets. <a href="https://example.org/a">Chart</a> <a href="javascript:private()">Label</a>
    <script>private()</script><script type="math/tex; mode=display">q^4</script>`
    )
    .replace(
      "<p>Write the area.</p>",
      "<p>Write the area.</p><ol><li>First</li><li>Next</li></ol><pre>t &lt; 2\n</pre>"
    );
  const sections = parse(qoj, html).statement.localizedContents[0].contentSections;
  assert.match(sections[0].text, /\[Chart\]\(https:\/\/example.org\/a\) Label\s*\n\$\$\nq\^4\n\$\$$/);
  assert.doesNotMatch(JSON.stringify(sections), /private|rendered|script>/);
  assert.equal(sections[2].text, "Write the area.\n\n1. First\n2. Next\n\n```\nt < 2\n```");
});
test("bounded HTML and structured data reject excessive work and duplicate keys", () => {
  bad(uoj, "x".repeat(2 * 1024 * 1024 + 1), "size");
  bad(uoj, "<span>".repeat(70), "size");
  bad(uoj, "<br>".repeat(30001), "size");
  bad(uoj, "x".repeat(1500001), "size");
  bad(luogu, luogu.html.replace('"data":', '"data":{},"data":'), "unknown_content");
  bad(
    luogu,
    structured({
      excess: "["
        .repeat(80)
        .split("")
        .reduce(a => [a], [])
    }),
    "size"
  );
  bad(luogu, structured({ contenu: { ...original, description: "`".repeat(20000) } }), "size");
  bad(luogu, structured({ contenu: { ...original, description: "[".repeat(40000) } }), "size");
  bad(atcoder, atcoder.html.replace("Print the count.", "<span hidden>secret rule</span>"), "unknown_content");
});

test("the original language is tied to its ID and any requested QOJ variant", () => {
  const versions = qoj.html
    .replace('<article class="uoj-article"', '<article data-lang="en" data-original="true" class="uoj-article"')
    .replace("</article>", '</article><article data-lang="zh" data-original="false">AI translation</article>');
  assert.deepEqual(parse(qoj, versions).statement, qoj.expected);
  bad(qoj, versions.replace('data-original="true"', 'data-original="false"'), "translated");
  bad(qoj, qoj.html.replace(/<article[^]*?<\/article>/, '<iframe src="/statement.pdf"></iframe>'), "pdf");
  bad(qoj, qoj.html.replace("Fold <span", "Fold <img src='chart.png'><span"), "image");
  bad(luogu, structured({ content: { ...original, name: "Conflicting title" } }), "identity");
  bad(luogu, structured({ content: { ...original, other: "secret" } }), "unknown_content");
  bad(luogu, structured({ moreRules: "unclassified" }), "unknown_content");
  bad(luogu, structured({ contenu: { ...original, locale: "" } }), "language");
  bad(atcoder, atcoder.html.replace("Sample Input 1", "<img>Sample Input 1"), "image");
});
test("a compiler example and a general warning are independent of genuine interaction rules", () => {
  const hint = "```cpp\ncout << x << endl;\n\n\nreturn 0;\n```";
  const page = structured({ content: { ...original, hint, background: "当评测机故障时请等待。" }, contenu: undefined });
  const result = parse(luogu, page);
  assert.equal(result.statement.problemType, "Traditional");
  assert.equal(result.statement.localizedContents[0].contentSections.at(-1).text, hint);
  assert.deepEqual(parse(luogu,page.replace("当评测机故障时请等待。", "向评测机询问。")).review.missing,["type"]);
  bad(atcoder, atcoder.html.replace("Print the count.", "This is an interactive problem."), "type");
});
test("complete display formulas and code survive markdown conversion, malformed TeX is refused", () => {
  const body = "<p>Use \\(k+1\\) and \\[2k\\].</p><pre><code>a\n\n\nb\n</code></pre>";
  const html = atcoder.html.replace("<p>Print the count.</p>", () => body);
  const prose = parse(atcoder, html).statement.localizedContents[0].contentSections;
  assert.equal(
    prose.find(section => section.sectionTitle === "Output").text,
    "Use $k+1$ and \n$$\n2k\n$$\n.\n\n```\na\n\n\nb\n```"
  );
  bad(atcoder, atcoder.html.replace("Print the count.", "$a^{2$"), "formula");
  bad(atcoder, atcoder.html.replace("Print the count.", "<var>\\includegraphics{chart}</var>"), "formula");
  bad(atcoder, atcoder.html.replace("Print the count.", "<custom-box>Rule</custom-box>"), "unknown_content");
  bad(
    luogu,
    structured({ contenu: { ...original, description: "[document](https://example.org/diagram.pdf)" } }),
    "pdf"
  );
  bad(
    luogu,
    structured({ contenu: { ...original, description: "[data](https://example.org/instance.zip)" } }),
    "attachment"
  );
  bad(luogu, structured({ contenu: { ...original, description: "<img src='chart.jpg'>" } }), "image");
});

const render = require("markdown-it")().use(require("markdown-it-math-loose"), {
  inlineOpen: "$",
  inlineClose: "$",
  blockOpen: "$$",
  blockClose: "$$",
  inlineRenderer: tex => "<inline>" + tex + "</inline>",
  blockRenderer: tex => "<block>" + tex.trim() + "</block>"
});
function output(html) {
  const draft = normalized(
    parse(
      atcoder,
      atcoder.html.replace("Print the count.", () => html)
    ).statement
  );
  return draft.localizedContents[0].contentSections.find(s => s.sectionTitle === "Output").text;
}
test("literal array brackets survive the renderer without becoming display formulas", () => {
  assert.equal(render.render(output("Use A[i] for i in [1,n]")).trim(), "<p>Use A[i] for i in [1,n]</p>");
});
test("all display sources make one separate rendered math block", () => {
  for (const source of [
    "\\[x^2\\]",
    "$$x^2$$",
    '<script type="math/tex; mode=display">x^2</script>',
    '<span class="katex-display"><annotation encoding="application/x-tex">x^2</annotation></span>'
  ]) {
    assert.equal(
      render.render(output("Use " + source + " here")).trim(),
      "<p>Use</p>\n<block>x^2</block>\n<p>here</p>"
    );
  }
});
test("hidden numbers cannot join a resource value", () => {
  bad(atcoder, atcoder.html.replace("2 sec", "<strong><span hidden>1</span></strong>2 sec"), "unknown_content");
  bad(qoj, qoj.html.replace("600 ms", '<span style="display: none">1</span>600 ms'), "unknown_content");
  bad(uoj, uoj.html.replace("$1\\texttt{s}$", "<span hidden>1</span>2 sec"), "unknown_content");
});
test("conflicting declarations in the same paragraph cannot select a protocol", () => {
  for (const prose of [
    "This is an interactive problem. Ask the judge. This is a communication problem. Run twice.",
    "This is a communication task and the task is interactive. Run twice and ask the judge."
  ]) {
    bad(atcoder, atcoder.html.replace("Print the count.", prose), "type");
  }
});
test("a displayed rule cannot be shorter or different in the structured fields", () => {
  for (const description of ["数一数。", "数一数 $m$ 朵花。"])
    bad(luogu, structured({ contenu: { ...original, description } }), "truncated");
  const hints = shown =>
    luogu.html.replace("</article>", "<section><h2>说明/提示</h2><div>" + shown + "</div></section></article>");
  assert.deepEqual(parse(luogu, hints(original.hint.slice(0, 5))).statement, luogu.expected);
  bad(luogu, hints("不同的文字。"), "truncated");
  bad(luogu, hints(original.hint + "新增。"), "truncated");
});
test("only an immediate initial LF is discarded, including in code", () => {
  const html = atcoder.html.replace("<pre>6</pre>", "<pre><!--layout-->\n6</pre>");
  assert.equal(parse(atcoder, html).statement.samples[1].outputData, "\n6");
  assert.equal(output("<pre><!--layout-->\ncode</pre>"), "```\n\ncode\n```");
});
test("a foreign paragraph cannot hide inside the chosen language", () => {
  const changed = atcoder.html.replace("<p>Print the count.</p>", '<p lang="ja">数を報告してください。</p>');
  bad(atcoder, changed, "language");
  bad(
    atcoder,
    atcoder.html.replace("Print the count.", '<span lang="ja">長い説明が含まれています。</span>'),
    "language"
  );
  assert.equal(output('Print <span lang="ja">花</span>.'), "Print 花.");
});

const { layouts } = require("./url-import/fixtures/pages.cjs");
test("a short foreign span needs surrounding prose in the selected language", () => {
  const phrase = '<span lang="ja">整数を出力する。</span>';
  for (const block of [phrase, "<p>" + phrase + "</p>", "<p>“" + phrase + "”</p>", "<p>" + phrase + phrase + "</p>"])
    bad(atcoder, atcoder.html.replace("<p>Print the count.</p>", block), "language");
  assert.equal(output('Return <span lang="ja">水</span>.'), "Return 水.");
});
test("a source paragraph cannot stand in for a missing statement", () => {
  const lines = ["<div>Source: X</div>", "Source: X", "<p>Source: X</p> <blockquote>Source: Y</blockquote>"];
  for (const replacement of [
    "",
    "<h2>Statement</h2>",
    "<h2>Statement</h2><p> </p>",
    ...lines.map(l => "<h2>Statement</h2>" + l)
  ])
    bad(qoj, layouts.badges.replace(/<h2>Statement<\/h2>.*?<\/p>/, replacement), "description");
});
function withIntroduction(introduction) {
  return layouts.badges.replace(/<p>Source: Paper puzzle<\/p><h2>Statement<\/h2>.*?<\/p>/, () => introduction);
}
test("two descriptions on one page are never merged into one", () => {
  const page = withIntroduction("<p>Source: X</p><p>Compute A.</p><h2>Statement</h2><p>Compute B.</p>");
  bad(qoj, page, "unknown_content");
});
test("inline source labels and their siblings form one attribution line", () => {
  for (const source of [
    "<strong>Source:</strong> X",
    "<p><b>Source</b>: <i>Y</i></p>",
    "<div>Source: A<br> <strong>Source:</strong> B</div>",
    "<blockquote>Source: A</blockquote><span>Source: B</span>"
  ]) {
    for (const intro of [source, source + "<h2>Statement</h2>", "<h2>Statement</h2>" + source])
      bad(qoj, withIntroduction(intro), "description");
  }
});
test("description lines after attribution survive once and in order", () => {
  const rendered = intro =>
    parse(qoj, withIntroduction(intro)).statement.localizedContents[0].contentSections.find(
      section => section.sectionTitle === "Description"
    ).text;
  assert.equal(rendered("<div>Source: X<br>Compute A+B.</div>"), "Source: X  \nCompute A+B.");
  assert.equal(rendered("<strong>Source:</strong> X<h2>Statement</h2>Compute A+B."), "**Source:** X\n\nCompute A+B.");
  assert.equal(
    rendered("<p>Source: X</p><h2>Statement</h2><div>Source: Y<br>Compute A+B.<br>Then double it.</div>"),
    "Source: X\n\nSource: Y  \nCompute A+B.  \nThen double it."
  );
  assert.equal(
    rendered("<div><p>Source: X</p><p>Compute <strong>A</strong> <em>plus B</em>.</p></div>"),
    "Source: X\n\nCompute **A** *plus B*."
  );
});
test("dialogue input and output both require a message outside the explanation column", () => {
  const { dialogue } = layouts;
  for (const code of [/<code>[08]<\/code>/g, /<code>0<\/code>/, /<code>8<\/code>/])
    bad(atcoder, dialogue.replace(code, "&nbsp;"), "type");
  bad(atcoder, dialogue.replace(/<td><\/td><td><code>8<\/code><\/td>/, '<td colspan="2">8</td>'), "type");
  for (const span of ["colspan", "rowspan"])
    bad(atcoder, dialogue.replace("<th>Input</th>", `<th ${span}="2">Input</th>`), "type");
});
test("resource values must be exactly representable in milliseconds and MiB", () => {
  const page = { url: "https://www.luogu.com.cn/problem/CF981B2", html: layouts.mirror };
  refuse(() => parse(page), "URL_FORMAT_UNSUPPORTED", "limits");
  bad(atcoder, atcoder.html.replace("2 sec", "2.0000000000000001 sec"), "limits");
  bad(qoj, qoj.html.replace("1 GiB", "1.00000000000001 GiB"), "limits");
  assert.equal(parse(atcoder, atcoder.html.replace("2 sec", "1.001 sec")).statement.judgeInfo.timeLimit, 1001);
  assert.equal(parse(qoj, qoj.html.replace("1 GiB", "0.125 GiB")).statement.judgeInfo.memoryLimit, 128);
});
test("Codeforces uses the holder and contest header, keeps time notices and reconstructs older HTML formulas", () => {
  const { archive } = layouts;
  const { statement } = parse(codeforces, archive);
  assert.deepEqual(statement.judgeInfo, {
    timeLimit: 1500,
    memoryLimit: 128,
    fileIo: { inputFilename: "input.txt", outputFilename: "output.txt" }
  });
  const sections = statement.localizedContents[0].contentSections;
  assert.deepEqual(
    sections.slice(0, 4).map(s => s.text),
    [
      "Execution time is scaled.",
      "Join $b_{k} \\cdot x^{3} \\ge 0 \\ldots$ rings.",
      "One number, $2 \\le m \\le 7$.",
      "Write `UP` **once**."
    ]
  );
  assert.deepEqual(statement.samples, codeforces.expected.samples);
  bad(codeforces, archive.replace("981B2", "981B1"), "identity");
  bad(codeforces, archive.replace("/contest/981", "/contest/982"), "identity");
  bad(codeforces, archive.replace(/<table>.*?<\/table>/, ""), "identity");
  bad(codeforces, archive.replace('data-content=" 6', 'data-content=" 5'), "sample_pairing", 1);
  bad(codeforces, archive.replace("<i>b</i>", '<img src="math.png">'), "image");
  bad(codeforces, archive.replace("<sub><i>k</i></sub>", "<sub></sub>"), "formula");
});
test("AtCoder retains details, summary, and a nested list following its parent item", () => {
  const { statement } = parse(atcoder, layouts.disclosure);
  const description = statement.localizedContents[0].contentSections[1].text;
  assert.equal(
    description,
    "**Types of $K$**\n\nUse these rules:\n\n- By height\n  - Low\n  - High\n- By color\n\nEnd of rules.\n\nCount tracks with $N$ bends."
  );
  assert.equal((render.render(description).match(/<li>/g) || []).length, 4);
  bad(atcoder, layouts.disclosure.replace(/<summary>.*?<\/summary>/, ""), "unknown_content");
});
test("AtCoder interaction tables remain text with no fabricated simulator samples", () => {
  const { dialogue } = layouts;
  const { statement } = parse(atcoder, dialogue);
  assert.equal(statement.problemType, "Interaction");
  assert.deepEqual(normalized(statement).samples, []);
  assert.ok(!("protocolSampleIndices" in statement));
  const sections = statement.localizedContents[0].contentSections;
  assert.equal(sections.at(-2).sectionTitle, "Input and Output");
  assert.deepEqual(sections.at(-1), {
    type: "Text",
    sectionTitle: "Sample Input and Output",
    text: "One exchange:\n\n| Input | Output | Meaning |\n| --- | --- | --- |\n|  | `8` | Guess |\n| `0` |  | Done |\n\nStop here."
  });
  bad(atcoder, dialogue.replace("This is an interactive task.", "This is a task."), "type");
  bad(atcoder, dialogue.replace("<th>Output</th>", "<th>Unknown</th>"), "type");
});
test("a Luogu mirror retains its own translation, visible fallback hint, PID and exact KiB label", () => {
  const page = { url: "https://www.luogu.com.cn/problem/CF981B2", html: layouts.mirror.replace("64000", "65536") };
  const result = parse(page);
  assert.equal(result.problemKey, "CF981B2");
  assert.equal(result.canonicalUrl, page.url);
  const [content] = result.statement.localizedContents;
  assert.equal(content.locale, "zh_CN");
  assert.equal(content.contentSections[1].text, original.description);
  assert.equal(content.contentSections.at(-1).text, "Five petals.");
  assert.equal(result.resourceLabels.memory, "65536 KiB");
  assert.equal(result.statement.judgeInfo.memoryLimit, 64);
  bad(page, page.html.replace('"id":"981B2"', '"id":"981B1"'), "identity");
  bad(page, page.html.replace("<div>Five petals.", "<div>Four petals."), "truncated");
});
test("QOJ badges, mixed source paragraphs and numbered examples keep their content", () => {
  const { badges } = layouts;
  const { statement } = parse(qoj, badges);
  assert.deepEqual(statement.judgeInfo, { timeLimit: 600, memoryLimit: 1024, fileIo: null });
  assert.deepEqual(
    statement.localizedContents[0].contentSections.slice(0, 2).map(s => s.text),
    ["Total points: 100", "Source: Paper puzzle\n\nFold $x^2$ sheets."]
  );
  assert.deepEqual(statement.samples, [
    { inputData: "3", outputData: "9" },
    { inputData: "5", outputData: "25" }
  ]);
  bad(qoj, badges.replace("Output 2", "Output 3"), "sample_pairing", 2);
  bad(qoj, badges.replace("600 ms", "<b hidden>6</b>600 ms"), "unknown_content");
  bad(
    qoj,
    badges.replace(
      /<article[^]*?<\/article>/,
      '<article></article><iframe src="/download.php?type=statement&amp;id=727" id="statements-pdf"></iframe>'
    ),
    "pdf"
  );
});
test("UOJ-family sample explanations are tied to the exact example and downloads identify the missing number", () => {
  const { localSamples } = layouts;
  const result = parse(uoj, localSamples);
  assert.equal(result.statement.localizedContents[0].contentSections[4].text, "按序排列。");
  assert.deepEqual(result.resourceLabels, { time: "1 s", memory: "256 MB" });
  bad(uoj, localSamples.replace("样例1解释", "样例2解释"), "sample_pairing", 2);
  bad(
    uoj,
    localSamples
      .replace("样例输入1", "样例 1 输入")
      .replace("样例输出1", "样例 1 输出")
      .replace("<h3>限制与约定", "<h3>样例 2</h3><p>请参阅下发文件。</p><h3>限制与约定"),
    "attachment",
    2
  );
  bad(
    uoj,
    uoj.html.replace("<h3>限制与约定", "<h3>样例二</h3><p>另见样例数据下载。</p><h3>限制与约定"),
    "attachment",
    2
  );
  bad(
    uoj,
    uoj.html.replace(
      "<h3>输入格式",
      "<h3>任务</h3><p>请实现计数函数。</p><h3>实现细节</h3><p>提交函数。</p><h3>输入格式"
    ),
    "type"
  );
  bad(qoj, qoj.html.replace("<h3>Output", "<h3>Implementation Details</h3><p>Submit two files.</p><h3>Output"), "type");
});

test("A large decimal boundary requires review before billing and never silently shrinks", () => {
  const { judgePreview } = require("./ai-judge-review.ts");
  const { decimalInputSize } = require("./ai-input-range.ts");
  for (const text of ["$10^{16777214}$", "10^9", "10.0", "n=30000000"])
    assert.equal(decimalInputSize(text), undefined);
  const limit = 32 * 1024 * 1024;
  for (const markdown of ["$10^{30000000}$", "n ≤ 10^30,000,000", "n <= 10^{30\\,000\\,000}", "30000001 digits"]) {
    const preview = judgePreview({ markdown });
    assert.deepEqual(preview.decimalInput, { bytes: 30000002, limit, possible: true });
    assert.deepEqual(preview.gaps, ["AI_LARGE_INPUT_CONFIRMATION_REQUIRED"]);
    assert.deepEqual(judgePreview({ markdown, judgeReview: { confirmed: true } }).gaps, []);
  }
  assert(decimalInputSize("10^16777215").possible);
  assert(decimalInputSize("10^33554430").possible);
  const markdown = "10^33554431";
  assert.deepEqual(judgePreview({ markdown, judgeReview: { confirmed: true } }).gaps, ["AI_DECIMAL_INPUT_TOO_LARGE"]);
  assert.deepEqual(judgePreview({ markdown, workflow: "draft_only" }).gaps, []);
});

test("AtCoder contest points remain distinct from the local maximum in both locales", () => {
  const { judgePreview } = require("./ai-judge-review.ts");
  const { translationPlan, translateFragments } = require("./ai-translation.ts");
  const { statement } = parse(atcoder, atcoder.html);
  assert.equal(judgePreview({}, statement).sourcePoints, "40");
  const source = statement.localizedContents[0];
  const plan = translationPlan([source], statement.samples.length);
  const text = { locale: "zh_CN", title: "题名", sampleExplanations: [] };
  for (const key of plan.fields) {
    if (key.startsWith("sample:")) text.sampleExplanations.push({ sampleId: Number(key.split(":")[1]), text:"说明" });
    else text[key]="译文";
  }
  const target = translateFragments(plan, text).content;
  assert.match(target.contentSections.find(s=>s.sectionTitle.includes("AtCoder")).text, /40 分。本站满分为 100 分/);
  assert.equal(translationPlan([source, target], statement.samples.length, "zh_CN"), undefined);
});
