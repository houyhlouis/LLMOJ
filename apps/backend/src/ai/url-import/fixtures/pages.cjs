const text = (sectionTitle, body) => ({ type: "Text", sectionTitle, text: body });
const sample = (sectionTitle = "Sample", sampleId = 0) => ({ type: "Sample", sectionTitle, text: "", sampleId });
const pair = (inputData, outputData) => ({ inputData, outputData });
function statement(locale, title, contentSections, samples, timeLimit, memoryLimit, fileIo = null) {
  return {
    localizedContents: [{ locale, title, contentSections }],
    samples,
    problemType: "Traditional",
    judgeInfo: { timeLimit, memoryLimit, fileIo }
  };
}
function page(url, body, lang = "en") {
  return `<html lang="${lang}"><head><link rel="canonical" href="${url}"></head>
  <body><nav>Menu</nav>${body}<footer>About</footer></body></html>`;
}

const at = "https://atcoder.jp/contests/snow42/tasks/snow42_c";
const atcoder = {
  url: at,
  key: "snow42/snow42_c",
  time: "2 sec",
  memory: "1024 MiB",
  html: page(
    at,
    `<span class="h2">C - Tracks <a class="btn" href="/contests/snow42/tasks/snow42_c/editorial">Guide</a></span>
  <p>Time Limit: 2 sec / Memory Limit: 1024 MiB</p>
  <div id="task-statement"><span class="lang">
  <span class="lang-ja"><section><h3>入力例 1</h3><pre>別の値</pre></section></span>
  <span class="lang-en">
    <p>Score : <var>40</var> points</p>
    <div class="part"><section><h3>Problem Statement</h3><p>Count tracks with <var>N</var> bends.</p></section></div>
    <section><h3>Constraints</h3><ul><li><var>1 &lt; N</var></li><li>Integer</li></ul></section>
    <div class="io-style">
      <section><h3>Input</h3><p>From standard input:</p><pre><var>N</var> <var>K</var>
<var>A_1</var>
</pre></section>
      <section><h3>Output</h3><p>Print the count.</p></section>
    </div>
    <hr><section><h3>Sample Input 1</h3><pre>
  2  1 
0
</pre></section>
    <section><h3>Sample Output 1</h3><pre>1
</pre><p>Only <b>one</b> track.</p></section>
    <section><h3>Sample Input 2</h3><pre>4 2<br>3</pre></section>
    <section><h3>Sample Output 2</h3><pre>6</pre></section>
  </span></span></div>`
  ),
  expected: statement(
    "en_US",
    "Tracks",
    [
      text("AtCoder contest score", "Score : $40$ points\n\nThe local maximum is 100 points."),
      text("Description", "Count tracks with $N$ bends."),
      text("Constraints", "- $1 < N$\n- Integer"),
      text("Input", "From standard input:\n\n$N$ $K$  \n$A_1$"),
      text("Output", "Print the count."),
      sample("Sample 1"),
      text("Sample Explanation 1", "Only **one** track."),
      sample("Sample 2", 1)
    ],
    [pair("  2  1 \n0\n", "1\n"), pair("4 2\n3", "6")],
    2000,
    1024
  ),
  remove: /<section><h3>Output<\/h3>.*?<\/section>/,
  reason: "output_format",
  badId: ["snow42_c", "snow42_d"],
  extra: ["<hr>", "<section><h3>Surprise</h3>Extra</section>"]
};
const cf = "https://codeforces.com/problemset/problem/981/B2";
const codeforces = {
  url: cf,
  key: "981/B2",
  time: "1.5 seconds",
  memory: "128 megabytes",
  html: page(
    cf,
    `<div class="problemindexholder" data-contest-id="981" problemindex="B2"><div class="problem-statement">
  <div class="header">
    <div class="title">B2. Beads</div>
    <div class="time-limit"><div class="property-title">time limit per test</div>1.5 seconds</div>
    <div class="memory-limit"><div class="property-title">memory limit per test</div>128 megabytes</div>
    <div class="input-file"><div class="property-title">input</div>beads.in</div>
    <div class="output-file"><div class="property-title">output</div>beads.out</div>
  </div>
  <div class="time-limit-notice">Time is doubled for Java.</div>
  <div><p>Join $$$n$$$ rings.</p></div>
  <div class="input-specification"><div class="section-title">Input</div><p>One number, $$$1 &#92;le n &#92;le 6$$$.</p></div>
  <div class="output-specification"><div class="section-title">Output</div><p>Write the string.</p></div>
  <div class="sample-tests"><div class="section-title">Examples</div>
    <div class="sample-test">
      <div class="input"><div class="title">Input<div class="input-output-copier">Copy</div></div><pre><div class="test-example-line test-example-line-even"> 6  </div><div class="test-example-line"></div><div class="test-example-line">1</div></pre></div>
      <div class="output"><div class="title">Output</div><pre>&amp;lt; &amp;&lt; &gt;<br><br></pre></div>
      <div class="input"><div class="title">Input</div><pre>5</pre></div>
      <div class="output"><div class="title">Output</div><pre></pre></div>
    </div>
  </div><div class="note"><div class="section-title">Note</div><p>A blank string is possible.</p></div>
  </div></div><span class="tag-box">strings</span>`
  ),
  expected: statement(
    "en_US",
    "Beads",
    [
      text("Time Limit Notice", "Time is doubled for Java."),
      text("Description", "Join $n$ rings."),
      text("Input", "One number, $1 \\le n \\le 6$."),
      text("Output", "Write the string."),
      sample("Sample 1"),
      sample("Sample 2", 1),
      text("Note", "A blank string is possible.")
    ],
    [pair(" 6  \n\n1\n", "&lt; &< >\n\n"), pair("5", "")],
    1500,
    128,
    { inputFilename: "beads.in", outputFilename: "beads.out" }
  ),
  tags: ["strings"],
  remove: /<div class="input-specification">.*?<\/p><\/div>/,
  reason: "input_format",
  badId: ["981/B2", "981/B1"],
  extra: ['<div class="note">', '<div class="else">Extra</div><div class="note">']
};
const lu = "https://www.luogu.com.cn/problem/P42008";
const original = {
  locale: "zh-CN",
  name: "花瓣",
  background: "花园。",
  description: "数一数 $n$ 朵花。",
  formatI: "读入一个整数。",
  formatO: "输出花瓣总数。",
  hint: "偶数时加一。\n\n|子任务|分数|\n|---|---|\n|1|40|\n|2|60|"
};
const problem = {
  pid: "P42008",
  type: "P",
  name: "Petals",
  content: { ...original, locale: "en", name: "Petals", description: "Other language." },
  contenu: original,
  attachments: [],
  samples: [
    ["2\n", "6\n"],
    ["0\n", ""]
  ],
  limits: { time: [750, 750], memory: [65536, 65536] }
};
const structured = (change = {}) =>
  page(
    lu,
    `<script id="lentille-context" type="application/json">${JSON.stringify({
      template: "problem.show",
      status: 200,
      data: { problem: { ...problem, ...change } }
    })}</script><article lang="zh-CN"><h1>P42008 花瓣</h1><section><h2>题目描述</h2><div>数一数 $n$ 朵花。</div></section></article>`,
    "zh-CN"
  );
const luogu = {
  url: lu + "?lang=zh-CN",
  key: "P42008",
  time: "750 ms",
  memory: "65536 KiB",
  html: structured(),
  expected: statement(
    "zh_CN",
    "花瓣",
    [
      text("题目背景", "花园。"),
      text("题目描述", "数一数 $n$ 朵花。"),
      text("输入格式", "读入一个整数。"),
      text("输出格式", "输出花瓣总数。"),
      sample("样例 1"),
      sample("样例 2", 1),
      text("说明/提示", "偶数时加一。\n\n|子任务|分数|\n|---|---|\n|1|40|\n|2|60|")
    ],
    [pair("2\n", "6\n"), pair("0\n", "")],
    750,
    64
  ),
  remove: /"formatO":"输出花瓣总数。",/g,
  reason: "output_format",
  badId: ["P42008 花瓣", "P42009 花瓣"],
  extra: ['"contenu":{', '"contenu":{"hiddenRule":"extra",']
};
const qo = "https://qoj.ac/problem/727/statement/en";
const qoj = {
  url: qo,
  key: "727",
  time: "600 ms",
  memory: "1 GiB",
  html: page(
    qo,
    `<h1 class="page-header">#727. Fold</h1>
  <div class="problem-limits">Time Limit: 600 ms / Memory Limit: 1 GiB</div>
  <div id="tab-statement"><article class="uoj-article" lang="en">
  <h3>Problem Description</h3><p>Fold <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span><span class="katex-html">rendered</span></span> sheets.</p>
  <h3>Input Format</h3><p>Read <span class="MathJax_Preview">x</span><span class="MathJax">rendered</span><script type="math/tex">x</script>.</p>
  <h3>Output</h3><p>Write the area.</p>
  <h3>Sample 1</h3><h4>Input</h4><pre>3</pre><h4>Output</h4><pre>9</pre>
  <h3>Scoring</h3><table><tr><th>Group</th><th>Points</th></tr><tr><td rowspan="2">A</td><td>10</td></tr><tr><td>90</td></tr></table>
  </article></div>`
  ),
  expected: statement(
    "en_US",
    "Fold",
    [
      text("Description", "Fold $x^2$ sheets."),
      text("Input", "Read $x$."),
      text("Output", "Write the area."),
      sample(),
      text("Scoring", "| Group | Points |\n| --- | --- |\n| A | 10 |\n| A | 90 |")
    ],
    [pair("3", "9")],
    600,
    1024
  ),
  remove: /<h3>Output<\/h3>.*?<\/p>/,
  reason: "output_format",
  badId: ["#727.", "#728."],
  extra: ["</article>", "<h3>Unrecognized</h3>New rule</article>"]
};
const uo = "https://uoj.ac/problem/392";
const uoj = {
  url: uo,
  key: "392",
  time: "1 s",
  memory: "256 MB",
  html: page(
    uo,
    `<h1 class="page-header text-center">#392. 集合</h1><a href="/problem/392/statistics">统计</a>
  <a href="/download/problem/392/attachment.zip">附件下载</a>
  <div class="tab-content"><div class="tab-pane active" id="tab-statement"><article class="uoj-article">
  <p>构造集合 $S$。</p><h3>输入格式</h3><p>一个数 $k$。</p><h3>输出格式</h3><p>输出元素。</p>
  <h3>样例一</h3><h4>input</h4><pre>
3  

</pre><h4>output</h4><pre>
3 4 5
</pre><h3>限制与约定</h3><p>$k &lt; 9$</p>
  <p><strong>时间限制</strong>：$1\\texttt{s}$</p><p><strong>空间限制</strong>：$256\\texttt{MB}$</p>
  <h3>下载</h3><p><a href="/download?id=392">样例数据下载</a></p>
  </article></div><div id="tab-custom-test"><pre>Do not use</pre></div><form>Submit</form></div>`,
    "zh-cn"
  ),
  expected: statement(
    "zh_CN",
    "集合",
    [
      text("题目描述", "构造集合 $S$。"),
      text("输入格式", "一个数 $k$。"),
      text("输出格式", "输出元素。"),
      sample("样例"),
      text("限制与约定", "$k < 9$")
    ],
    [pair("3  \n\n", "3 4 5\n")],
    1000,
    256
  ),
  remove: /<p>构造集合.*?<\/p>/,
  reason: "description",
  badId: ["/392/statistics", "/393/statistics"],
  extra: ["</article>", "<h3>更多</h3>未知要求</article>"]
};
module.exports = { pages: { atcoder, codeforces, luogu, qoj, uoj }, structured, original };

const archive = codeforces.html
  .replace(/<link rel="canonical"[^>]+>/, "<title>Problem - 981B2 - Codeforces</title>")
  .replace('data-contest-id="981"', "")
  .replace(
    "<nav>Menu</nav>",
    `<table><tr><th><a href="/contest/981">Winter series</a></th></tr></table>
 <div class="roundbox sidebox highlight-blue"><div class="caption">Attention</div><div>Execution time is scaled.</div></div>`
  )
  .replace('<div class="time-limit-notice">Time is doubled for Java.</div>', "")
  .replace("beads.in", "input.txt")
  .replace("beads.out", "output.txt")
  .replace("$$$n$$$", '<span class="tex-span"><i>b</i><sub><i>k</i></sub> · <i>x</i><sup>3</sup> ≥ 0 …</span>')
  .replace("$$$1 &#92;le n &#92;le 6$$$", '<span class="tex-span">2&thinsp;≤&thinsp;<i>m</i>&thinsp;≤&thinsp;7</span>')
  .replace(
    "Write the string.",
    'Write <span class="tex-font-style-tt">UP</span> <span class="tex-font-style-bf">once</span>.'
  )
  .replace('<pre><div class="test-example-line', '<pre data-content=" 6  \n\n1\n">\n<div class="test-example-line');
const disclosure = atcoder.html.replace(
  "<p>Count tracks with",
  `<details><summary>Types of <var>K</var></summary>Use these rules:
 <ul><li>By height</li><ul><li>Low</li><li>High</li></ul><li>By color</li></ul>End of rules.</details><p>Count tracks with`
);
const dialogue = atcoder.html.replace("Count tracks with", "This is an interactive task. Ask the judge about").replace(
  /<div class="io-style">[^]*?<\/span><\/span>/,
  `<section><h3>Input and Output</h3><p>Print your guess and flush. Read the reply.</p></section>
 <section><h3>Sample Input and Output</h3><p>One exchange:</p><table>
 <thead><tr><th>Input</th><th>Output</th><th>Meaning</th></tr></thead>
 <tbody><tr><td></td><td><code>8</code></td><td>Guess</td></tr><tr>
 <tbody><tr><td><code>0</code></td><td></td><td>Done</td></tr><tr>
 </tbody></table><p>Stop here.</p></section></span></span>`
);
const badges = qoj.html
  .replace(
    '<div class="problem-limits">Time Limit: 600 ms / Memory Limit: 1 GiB</div>',
    `<div class="uoj-content"><div class="row"><span class="badge">Time Limit: 600 ms</span>
 <span class="badge">Memory Limit: 1 GiB</span><span class="badge">Total points: 100</span></div></div>`
  )
  .replace("<h3>Problem Description</h3>", "<p>Source: Paper puzzle</p><h2>Statement</h2>")
  .replace(
    /<h3>Sample 1[^]*?<\/pre><h4>Output<\/h4><pre>9<\/pre>/,
    `<h2>Example</h2><h3>Input 1</h3><pre><code class="sh_plain">3</code></pre><h3>Output 1</h3><pre>9</pre>
 <h3>Input 2</h3><pre>5</pre><h3>Output 2</h3><pre>25</pre>`
  );
const localSamples = uoj.html
  .replace("<h3>样例一</h3><h4>input</h4>", "<h3>样例输入1</h3>")
  .replace("<h4>output</h4>", "<h3>样例输出1</h3>")
  .replace("<h3>限制与约定</h3>", "<h3>样例1解释</h3><p>按序排列。</p><h3>限制与约定</h3>");
const mirror = structured({
  pid: "CF981B2",
  type: "CF",
  vjudge: { id: "981B2", link: "https://codeforces.com/problemset/problem/981/B2" },
  contenu: { ...original, hint: null },
  content: { ...original, locale: "en", hint: "Five petals." },
  limits: { time: [900], memory: [64000] }
})
  .replaceAll("P42008", "CF981B2")
  .replace("</article>", "<section><h2>说明/提示</h2><div>Five petals.</div></section></article>");
module.exports.layouts = { archive, disclosure, dialogue, badges, localSamples, mirror };
