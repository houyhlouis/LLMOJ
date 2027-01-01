/** Classify an explicit C++ callback interface before prose heuristics.
 * Two-role graders and output-only tasks are classified separately. */
export function linkedInterface(text: string) {
  const compact = text.replace(/[\x60*]/g, "").replace(/\\_/g, "_");
  const named =
    /\bint\s+hack\s*\(\s*\)/.test(compact) &&
    /\blong\s+long\s+collisions\s*\(\s*(?:std\s*::\s*)?vector\s*<\s*long\s+long\s*>/i.test(compact);
  if (named) return "apio-hack" as const;
  if (
    !/(?:do not|must not|should not|no)\s+(?:write |implement |define |include )?(?:a\s+)?(?:int\s+)?main\b|(?:不应|不要|无需|不需要|不能)[^。\n]{0,24}main\b|(?:grader|评测程序).{0,45}(?:calls?|调用)/i.test(
      compact
    )
  )
    return null;
  const signatures = compact.match(
    /\b(?:int|void|bool|double|long long|(?:std::)?(?:string|vector<[^>\n]+>))\s+(?!main\b)\w+\s*\([^()\n]{0,320}\)/g
  );
  return signatures?.length >= 2 && /callback|may call|can call|回调|可以调用|交互库|交互函数/i.test(compact)
    ? ("linked" as const)
    : null;
}

export function multipleAnswers(text: string) {
  return /(?:\b(?:print|output|return|provide|construct|give)\s+(?:any|one)\s+(?:one\s+)?(?:of (?:them|the (?:answers|solutions))|(?:valid |possible |optimal |such |suitable |correct )+(?:answer|solution|sequence|array|permutation|construction|order|one|path|pair|string|tree|assignment|matrix|graph|plan))\b|\b(?:multiple|several|many) (?:valid |correct |optimal |possible )?(?:answers?|solutions?)\b[^.\n]{0,100}\bany\b|(?:输出|给出|构造)(?:其中)?(?:任意|任一|随便)(?:一个|一组|一种|一条|一份|一个合法的|一|满足|合法|解|方案)|(?:多解|多个(?:答案|解)|多种(?:方案|答案))[^。\n]{0,40}(?:任意|任一|均可|都可|任何))/i.test(
    text
  );
}

export function sourceScoringStyle(text: string) {
  if (
    /(?:pass|solve)[^.。\n]{0,20}all (?:tests?|test ?cases?) (?:in|of) (?:the |a |each )?(?:group|subtask)|(?:each|a) (?:group|subtask)[^.。\n]{0,60}all (?:tests?|test ?cases?)|(?:子任务|测试组|组内)[^。\n]{0,60}(?:全部|所有)[^。\n]{0,15}(?:通过|正确)|(?:通过|答对)[^。\n]{0,16}(?:该组|子任务)[^。\n]{0,15}(?:所有|全部)/i.test(
      text
    )
  )
    return "GroupMin" as const;
  return undefined;
}
