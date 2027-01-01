import { existingScoring } from "./ai-judging-contract";

/** Facts supplied by the backend, not inferred from a matching search result. */
export function aiTutorialFacts(
  judgeInfo: { subtasks?: Array<{ points?: number; scoringType?: string; testcases?: unknown[] }> },
  willGenerateData: boolean,
  source: { url?: string; title?: string; searchEvidence?: string }
) {
  const subtasks = (judgeInfo.subtasks || []).map(group => ({
    points: group.points,
    scoringType: group.scoringType,
    caseCount: group.testcases?.length || 0
  }));
  const partialScoring =
    subtasks.some(group => group.scoringType === "Sum" && group.caseCount > 1) ||
    subtasks.filter(group => group.points > 0 && group.caseCount > 0).length > 1;
  return {
    scoring: {
      currentSubtasks: subtasks,
      currentPartialScoring: partialScoring ? "possible" : "not established",
      futureDataGeneration: willGenerateData,
      instructions: willGenerateData
        ? "This tutorial precedes data generation. Current settings may be replaced. Final subtask allocation and case count are not yet verified; the generator publishes Sum scoring. Never claim there are no subtasks or no partial scores. Explain the full-score algorithm and defer final scoring details to the active judging configuration."
        : "Describe only the supplied active judging facts. Sum awards case-by-case points; failing some cases may still earn points. Missing subtasks are not evidence of all-or-nothing scoring. Do not invent scoring rules."
    },
    source: {
      relatedReferenceUrl: source.url || null,
      relatedReferenceTitle: source.title || null,
      searchEvidence: source.searchEvidence || null,
      exactStatementAndSamplesVerified: false,
      instructions:
        "The stored source URL and semantic search match identify a related reference, not verified provenance of this local statement or its samples. Call it a related/reference problem in both languages. Do not call it the original source of this statement or samples. Use local samples as authoritative; matching algorithms, constraints or outputs do not prove sample identity. Do not invent a source when absent."
    }
  };
}

interface ScoringInfo {
  subtasks?: { points?: number; scoringType?: string; dependencies?: number[]; testcases?: unknown[] }[];
}

/** The preprocessed settings used to pin submissions include automatically paired cases. Never expose their names. */
export function activeTutorialFacts(
  judgeInfo: ScoringInfo,
  status: "active" | "pending" | "replacement_approved" | "unconfigured",
  source: Parameters<typeof aiTutorialFacts>[2]
) {
  const base = aiTutorialFacts(judgeInfo, status === "pending" || status === "replacement_approved", source);
  const scoring = existingScoring(judgeInfo);
  return {
    ...base,
    scoring: {
      ...base.scoring,
      status,
      currentPartialScoring:
        scoring?.policy.subtasks.some(
          (s, i) => s.scoringType === "Sum" && judgeInfo.subtasks[i].testcases?.length > 1
        ) ||
        (scoring?.policy.subtasks.filter((s, i) => s.points > 0 && judgeInfo.subtasks[i].testcases?.length).length ||
          0) > 1
          ? "possible"
          : "not established",
      currentSubtasks: (scoring?.policy.subtasks || []).map((s, i) => ({
        subtask: i + 1,
        scoringType: s.scoringType,
        points: s.points,
        dependencies: s.dependencies.map(index => index + 1),
        caseCount: judgeInfo.subtasks[i].testcases?.length || 0
      })),
      instructions:
        "These are the active judging facts, with one-based subtask numbers. Sum adds weighted case scores, GroupMin takes the minimum, GroupMul multiplies normalized scores. Only describe a rule for a group with that rule. Dependencies can cap its result. Pending generation, including an approved replacement, has unverified final scoring and case counts. Do not promise any future aggregation or extrapolate from missing data."
    }
  };
}

function groupIn(clause: string) {
  // “2 个子任务” counts subtasks. Only “第 2 个子任务” or “子任务 2” identifies the second one.
  const found = clause
    .replace(/\$(\d+)\$/g, "$1")
    .match(/(?:subtask|group)\s*#?\s*(\d+)|第\s*(\d+)\s*(?:个)?(?:子任务|组)|(?:子任务|测试组)\s*(\d+)/i);
  return found ? Number(found[1] || found[2] || found[3]) : undefined;
}

function exampleCount(clause: string) {
  return /\b(?:sample|example|illustrative|hypothetical)\s+(?:input|file|run|data)\b|(?:样例|示例)(?:输入|文件|数据)/i.test(
    clause
  );
}

/** A listed count without a group number is unambiguous only for a single installed group.
 * Never infer the judge's case count from a sample input or an earlier configuration. */
function installedCountIssue(
  clause: string,
  group: number | undefined,
  facts: ReturnType<typeof activeTutorialFacts>
): number | undefined {
  const { status, currentSubtasks } = facts.scoring;
  if (
    status !== "active" ||
    exampleCount(clause) ||
    !currentSubtasks.length ||
    (group === undefined && currentSubtasks.length !== 1)
  )
    return undefined;
  if (
    /\b(?:old|previous|original|formerly|before|if|when|not|never)\b|原先|原题|此前|之前|并非|不是|如果|假设/i.test(
      clause
    )
  )
    return undefined;
  const plain = clause.replace(/[$*]/g, "").trim();
  const listed = plain.match(
    /\b(?:(?:recorded|listed|active|current) (?:test )?case count (?:is|of)|lists a (?:test )?case count of)\s*(\d+|zero)\b|\b(\d+|zero) listed (?:test )?cases?\b|(?:记录|列出|当前|现有|生效)[^。]{0,12}?(?:测试用例|测试点|用例)(?:数|数量)为\s*(\d+)/i
  );
  const attached =
    group === undefined
      ? undefined
      : plain.match(
          /^(?:(?:subtask|group)\s*#?\s*\d+\s+)?with\s+(\d+)\s+(?:test ?cases?|cases?)\b|^(?:子任务\s*\d+\s*)?共\s*(\d+)\s*个?测试(?:点|用例)/i
        );
  const count = (listed ?? attached)?.slice(1).find(Boolean);
  if (count === undefined) return undefined;
  const number = group ?? 1;
  const stated = /^zero$/i.test(count) ? 0 : Number(count);
  return currentSubtasks[number - 1]?.caseCount === stated ? undefined : number;
}

function scoringContradiction(
  sentence: string,
  facts: ReturnType<typeof activeTutorialFacts>,
  number?: number
): boolean {
  const { currentSubtasks: groups, futureDataGeneration } = facts.scoring;
  const selected = number !== undefined ? groups.filter(g => g.subtask === number) : groups;
  const mentionsScoring =
    number !== undefined || /scor|points?|credit|aggregat|subtask|group|计分|得分|分数|子任务|测试组/i.test(sentence);
  if (!mentionsScoring) return false;
  const denied = /(?:不(?:采用|使用|是|依赖|含)|并非|不是|\b(?:not|never|doesn\x27t)\b)/i.test(sentence);
  const methods = [
    [
      /\bGroupMin\b|(?:minimum|lowest) (?:test(?:case)? |case )?score|(?:最低|最小)(?:测试点)?(?:得分|分数)|取(?:最小值|最低分)/i,
      "GroupMin"
    ],
    [/\bGroupMul\b|product of (?:the )?(?:normalized |case )?scores|(?:得分|分数)(?:的)?乘积|乘积计分/i, "GroupMul"],
    [
      /\bSum (?:scoring|aggregation)|\bSum\s*(?:计分|评分)|(?:uses?|using|scored by|aggregation is) (?:the )?Sum\b|sum of (?:the )?(?:weighted |case )?scores|case.by.case points|逐(?:测试)?点(?:加|计)分|(?:得分|分数)(?:之和|之总和|相加)|累加计分|(?:采用|使用|均为|均按)\s*(?:Sum\b|求和(?:计分)?)/i,
      "Sum"
    ]
  ] as const;
  const future = /(?:will|future|after generation|generator (?:publishes|produces)|最终|将(?:会)?|生成后)/i.test(
    sentence
  );
  for (const [pattern, method] of methods) {
    if (!pattern.test(sentence)) continue;
    if (
      (future && futureDataGeneration) ||
      !selected.length ||
      selected.some(group => (group.scoringType !== method) !== denied)
    )
      return true;
  }
  if (number !== undefined) {
    const count = exampleCount(sentence)
      ? null
      : sentence.match(
          /(?:contains?|has|includes?)\s+(\d+)\s+(?:test ?cases?|cases?)|(?:含|有)\s*(\d+)\s*(?:个)?测试(?:点|用例)/i
        );
    const points = sentence.match(
      /(?:worth|awards?|(?:is )?valued at)\s+(\d+(?:\.\d+)?)\s+(?:points?|pts?)|(?:满分|占|分值(?:为)?|值)\s*(\d+(?:\.\d+)?)\s*分/i
    );
    const dependency = sentence.match(
      /depends? on (?:subtask|group)\s*#?\s*(\d+)|依赖(?:于)?(?:子任务|测试组)\s*(\d+)/i
    );
    if ((count || points || dependency) && (!selected.length || (future && futureDataGeneration))) return true;
    if (count && (selected[0].caseCount !== Number(count[1] || count[2])) !== denied) return true;
    if (points && (selected[0].points !== Number(points[1] || points[2])) !== denied) return true;
    if (dependency && selected[0].dependencies.includes(Number(dependency[1] || dependency[2])) === denied) return true;
  }
  return false;
}

export type TutorialFactIssue = {
  reason:
    "SCORING_CONTRACT_CONTRADICTION" | "UNSUPPORTED_NO_PARTIAL_SCORE_CLAIM" | "UNVERIFIED_SOURCE_PROVENANCE_CLAIM";
  group?: number;
};

function deniesPartial(sentence: string) {
  // A zero score for an individual submission, test or all-or-nothing group can be entirely correct.
  if (
    /(?:if |when |fails? |failing |invalid |wrong |incorrect |submission |this case|this (?:subtask|group)|若|如果|未通过|错误|该组|本组|该子任务)/i.test(
      sentence
    ) &&
    !/(?:this|the) (?:task|problem)|overall|本题|全题/i.test(sentence)
  )
    return false;
  return /(?:没有|无|不设|不提供|不支持)[^。\n]{0,16}部分分|no\s+(?:subtasks?\s+(?:or|and)\s+)?partial\s+(?:scores?|credit|points?)|(?:does not|doesn\x27t|never)\s+(?:offer|award|allow|give|support)\s+partial\s+(?:scores?|credit|points?)|(?:the|this) (?:task|problem)[^.!?\n]{0,24}\bno (?:credit|scores?)\b/i.test(
    sentence
  );
}

/** Reject specific known contradictions, scoped to individual claims. */
export function tutorialFactIssue(text: string, facts: ReturnType<typeof aiTutorialFacts>): TutorialFactIssue | null {
  const prose = text.replace(/```[\s\S]*?```/g, "");
  for (const sentence of prose.split(/(?:[。；;\n!?]|\.(?=\s|$))+/)) {
    let group: number | undefined;
    // Keep the subject across coordinated predicates, including after a negated predicate.
    for (const clause of sentence.split(
      /(?:,?\s+(?:and|but|while|whereas)\s+(?:the\s+)?|,\s*|[，、](?:而)?|而|但是?|且)(?!(?:partial\s+(?:scores?|points?|credit)|samples?\b|部分分))/i
    )) {
      const number = groupIn(clause);
      if (number !== undefined && !/^\s*(?:does (?:not )?depend|depends?|(?:不)?依赖)/i.test(clause)) group = number;
      if (
        /(?:不能|不应|不要|不可|并未|尚未|未核实|无法确认|(?:not|never|cannot|can\x27t)\s+(?:say|claim|assume|infer|assert|verify|conclude|tell|establish))/i.test(
          clause
        )
      )
        continue;
      if ("status" in facts.scoring) {
        const active = facts as ReturnType<typeof activeTutorialFacts>;
        const badCount = installedCountIssue(clause, group, active);
        if (badCount !== undefined) return { reason: "SCORING_CONTRACT_CONTRADICTION", group: badCount };
        if (scoringContradiction(clause, active, group))
          return { reason: "SCORING_CONTRACT_CONTRADICTION", ...(group !== undefined && { group }) };
      }
      if (
        deniesPartial(clause) &&
        (facts.scoring.futureDataGeneration ||
          facts.scoring.currentPartialScoring === "possible" ||
          !facts.scoring.currentSubtasks.length)
      )
        return { reason: "UNSUPPORTED_NO_PARTIAL_SCORE_CLAIM" };
      if (
        facts.source.relatedReferenceUrl &&
        !/(?:不是|并非|未|不能|not |never |cannot |can\x27t )/i.test(clause) &&
        (/(?:题面|样例)[^。\n]{0,30}(?:原始出处|原始来源)|原题(?:面)?[^。\n]{0,30}(?:来自|来源于|出自|参考链接)|(?:引用|参考|来源|原题)(?:页面|网页|链接)[^。\n]{0,35}(?:题面|样例)/.test(
          clause
        ) ||
          /original\s+source\s+of\s+(?:the\s+)?statement\s+and\s+samples?|(?:original\s+(?:problem\s+)?statement|(?:original|provided)\s+samples?)[^.!\n]{0,100}(?:source|found|available|from|reference|https?:)|(?:source|reference|linked\s+page)[^.!\n]{0,100}(?:original\s+(?:problem\s+)?statement|(?:original|provided)\s+samples?)/i.test(
            clause
          ))
      )
        return { reason: "UNVERIFIED_SOURCE_PROVENANCE_CLAIM" };
    }
  }
  return null;
}

export function aiTutorialFactViolation(text: string, facts: ReturnType<typeof aiTutorialFacts>): string | null {
  return tutorialFactIssue(text, facts)?.reason ?? null;
}

/** Public facts only. No test filenames, private data or model text enter this section. */
export function tutorialJudgingNotes(
  facts: ReturnType<typeof aiTutorialFacts>,
  locale: string,
  fileIo: { inputFilename: string; outputFilename: string } | null,
  mode: string
) {
  if (!("status" in facts.scoring) || facts.scoring.status !== "active") return "";
  const { currentSubtasks } = (facts as ReturnType<typeof activeTutorialFacts>).scoring;
  const zh = locale === "zh_CN";
  const io =
    mode === "linked"
      ? zh
        ? "按题面给出的函数接口提交。"
        : "Submit the functions specified in the statement."
      : mode === "interactive"
        ? zh
          ? "按题面规定的交互协议通信，每次输出后刷新。"
          : "Follow the interaction protocol and flush after each message."
        : fileIo
          ? zh
            ? `从 \`${fileIo.inputFilename}\` 读取，向 \`${fileIo.outputFilename}\` 写入。`
            : `Read from \`${fileIo.inputFilename}\` and write to \`${fileIo.outputFilename}\`.`
          : zh
            ? "使用标准输入和标准输出。"
            : "Use standard input and standard output.";
  const rows = [zh ? "### 评测方式" : "### Judging", "", io];
  if (currentSubtasks.length) {
    const method = {
      Sum: zh ? "测试点加权求和" : "Weighted sum",
      GroupMin: zh ? "组内最低分" : "Minimum",
      GroupMul: zh ? "归一化得分的乘积" : "Product of normalized scores"
    };
    rows.push(
      "",
      zh ? "| 子任务 | 分值 | 测试点数 | 计分方式 | 依赖 |" : "| Subtask | Points | Cases | Scoring | Depends on |",
      "| --- | --- | --- | --- | --- |"
    );
    for (const g of currentSubtasks)
      rows.push(
        `| ${g.subtask} | ${g.points} | ${g.caseCount} | ${method[g.scoringType]} | ${g.dependencies.join(", ") || "—"} |`
      );
  }
  return `\n\n${rows.join("\n")}`;
}
