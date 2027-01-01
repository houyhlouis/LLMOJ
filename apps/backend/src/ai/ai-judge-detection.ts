/** Keep pointer syntax intact, even when removing Markdown code spans. */
export function cppInterfaceText(text: string) {
  return text.replace(/\x60/g, "").replace(/\\_/g, "_");
}

/** Recognize a wider set of declarations than we can adapt. Never read just the
 * "int" suffix of a different result type, or omit one callback from an API. */
export function cppDeclarations(text: string) {
  const declarations: { index: number; name: string; result: string; args?: string }[] = [];
  const pattern =
    /\b((?:(?:const|volatile|static|inline|constexpr|signed|unsigned|short|long)\s+){0,6}[A-Za-z_][\w:]{0,95}(?:[ \t]*<[^(){};\n]{1,160}>)?)(\s*[*&]{1,4}\s*|\s+)([A-Za-z_]\w{0,95})\s*\(/g;
  for (const m of text.matchAll(pattern)) {
    const result = m[1].replace(/\s+/g, " ");
    if (/^(?:to|the|a|your|function|calls?|returns?|using|of|from|for|by|with|then|cpp)$/.test(result)) continue;
    const start = m.index + m[0].length;
    const args = /^([^()\n]{0,320})\)/.exec(text.slice(start, start + 321))?.[1]?.trim();
    // A reference such as "calls solve()" is prose. Allow user-defined types
    // in declarations, but never emit their names in an automatic grader.
    if (
      !/^(?:auto|bool|char|const|double|float|int|long|short|signed|unsigned|void|volatile|static|inline|constexpr|string|ll|i64|u64)\b|::|<|_t$/.test(
        result
      ) &&
      !/(?:implement|write|call|callback|实现|编写|调用|提供)\s*[:：]?\s*$/i.test(
        text.slice(Math.max(0, m.index - 48), m.index)
      ) &&
      !/^[^()\n]{0,320}\)\s*;/.test(text.slice(start, start + 342))
    )
      continue;
    declarations.push({ index: m.index, name: m[3], result: result + m[2].trim(), args });
  }
  return declarations;
}

/** Classify an explicit C++ callback interface before prose heuristics.
 * Two-role graders and output-only tasks are classified separately. */
export function linkedInterface(text: string) {
  const compact = cppInterfaceText(text);
  const named = /\bhack\s*\(/.test(compact) && /\bcollisions\s*\([^()\n]{0,120}vector\s*</.test(compact);
  if (
    !named &&
    !/(?:public header|头文件|#include\s*"[A-Za-z_]\w{0,64}\.h(?:pp)?")/i.test(compact) &&
    !/(?:do not|must not|should not|no)\s+(?:write |implement |define |include )?(?:a\s+)?(?:int\s+)?main\b|(?:不应|不要|无需|不需要|不能)[^。\n]{0,24}main\b|(?:grader|评测程序).{0,45}(?:calls?|调用)/i.test(
      compact
    )
  )
    return null;
  const signatures = cppDeclarations(compact).filter(f => f.name !== "main");
  if (named && signatures.some(f => f.name === "hack") && signatures.some(f => f.name === "collisions"))
    return "apio-hack" as const;
  return signatures.length >= 2 &&
    /callback|may call|can call|回调|可(?:以)?调用|交互库|交互函数|(?:评测程序|评测库)提供/i.test(compact)
    ? ("linked" as const)
    : null;
}

export function multipleAnswers(text: string) {
  const cleaned = text.replace(
    /(?:\b(?:not|never|no|cannot|can't|mustn't)\s+(?:use |be |print |output )?|(?:不是|不允许|不可|无需|不能)(?:任意|输出|使用)?)(?:any\b|SPJ\b|special judge\b|特判|特殊评测|任意|任一)/gi,
    ""
  );
  return /(?:\b(?:print|output|return|provide|construct|give)\s+any\s+(?:valid|possible|optimal|suitable|correct)\s+[a-z]|\b(?:print|output|return|provide|construct|give)\s+(?:any|one)\s+(?:one\s+)?(?:of (?:them|the (?:answers|solutions))|(?:valid |possible |optimal |such |suitable |correct )+(?:answer|solution|sequence|array|permutation|construction|order|one|path|pair|string|tree|assignment|matrix|graph|plan))\b|\b(?:multiple|several|many) (?:valid |correct |optimal |possible )?(?:answers?|solutions?)\b[^.\n]{0,100}\bany\b|(?:输出|给出|构造)(?:其中)?(?:任意|任一|随便)(?:一个|一组|一种|一条|一份|一个合法的|一|满足|合法|解|方案)|(?:多解|多组(?:答案|解)|多个(?:答案|解)|多种(?:方案|答案))[^。\n]{0,40}(?:任意|任一|均可|都可|任何))/i.test(
    cleaned
  );
}

/** A judge label alone gives no evidence that two distinct solutions exist. */
export function specialJudge(text: string) {
  const cleaned = text.replace(
    /(?:\b(?:no|without|not|does not|do not|never)\s+(?:a |an |use |require )*|(?:不使用|不用|不是|不需要|无需|无|未开)(?:开启)?\s*)(?:SPJ\b|special[ -]judge\b|特判|特殊评测)/gi,
    ""
  );
  return /\b(?:SPJ|special[ -]judge)\b|(?:开启|使用|本题为|本题有|采用)(?:了)?(?:特判|特殊评测)|^\s*(?:特判|特殊评测)\s*$/im.test(
    cleaned
  );
}

/** Only general rules apply to every proposed group. A single numbered group
 * or a negated requirement must never turn a whole task into GroupMin. */
export function sourceScoringStyle(text: string) {
  for (const sentence of text.split(/[.。\n!?！？]/)) {
    if (/\b(?:not|never|without|needn't|except|unless)\b|不(?:需要|必|用|要求|一定)|无需|除外/i.test(sentence))
      continue;
    if (
      /(?:pass|solve)[^,，]{0,20}all (?:tests?|test ?cases?) (?:in|of) (?:the |a |each |every )?(?:group|subtask)\b(?!\s*[$#\d])|(?:each|every|a) (?:group|subtask)\b(?!\s*[$#\d])[^,，]{0,60}all (?:tests?|test ?cases?)/i.test(
        sentence
      ) ||
      /(?:每个|每一|各个|所有|一个)(?:子任务|测试组)[^，]{0,60}(?:全部|所有)[^，]{0,15}(?:通过|正确)|(?:通过|答对)[^，]{0,16}(?:该组|子任务|测试组)(?!\s*[$#\d])[^，]{0,15}(?:所有|全部)|组内(?:的)?(?:所有|全部)测试点.{0,16}(?:通过|正确)/.test(
        sentence
      )
    )
      return "GroupMin" as const;
  }
  return undefined;
}
