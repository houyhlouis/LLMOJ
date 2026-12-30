import React from "react";
import { Header } from "semantic-ui-react";
import type MarkdownIt from "markdown-it";
import { standardSectionId } from "@judge-protocol/statement-template";

import MarkdownContent from "@/markdown/MarkdownContent";
import { aiText } from "./api";
import { type AiUrlReviewData, judgeName } from "./urlImport";
import style from "./Ai.module.less";

// The server refuses statements that need an image. If one slipped through, it must not be loaded from elsewhere.
const withoutImages = { onPatchRenderer: (renderer: MarkdownIt) => void renderer.disable("image") };

type Statement = AiUrlReviewData["statement"];

const typeName = ({ problemType, communicationMode }: Statement) =>
  ({
    Traditional: aiText("传统题", "Traditional"),
    Interaction: aiText("交互题", "Interactive"),
    Communication:
      communicationMode === "grader"
        ? aiText("通信题（grader 函数接口）", "Communication (function grader)")
        : aiText("通信题（独立运行两轮）", "Communication (two separate runs)")
  })[problemType];

const languageName = (locale: string) =>
  ({ zh_CN: aiText("中文", "Chinese"), en_US: aiText("英文", "English") })[locale] ?? locale;

function ioName({ judgeInfo, problemType }: Statement) {
  if (problemType !== "Traditional") return aiText("按题面的交互方式", "As the statement's protocol says");
  const { fileIo } = judgeInfo;
  return fileIo
    ? aiText(
        `文件：${fileIo.inputFilename} → ${fileIo.outputFilename}`,
        `Files: ${fileIo.inputFilename} → ${fileIo.outputFilename}`
      )
    : aiText("标准输入输出", "Standard input and output");
}

/** One half of a sample, character for character. What can't be seen in the box is said in words. */
function SamplePart({ label, text }: { label: string; text: string }) {
  const notes = [
    !text && aiText("内容为空", "empty"),
    !!text && !text.endsWith("\n") && aiText("末尾没有换行", "no line break at the end"),
    /[ \t]+$/m.test(text) && aiText("有行尾空格", "spaces at the end of a line")
  ].filter(Boolean);
  return (
    <div>
      <h5>
        {label}
        {notes.length > 0 && <small> ({notes.join(aiText("；", "; "))})</small>}
      </h5>
      {text && (
        <pre tabIndex={0} role="region" aria-label={label}>
          {text}
        </pre>
      )}
    </div>
  );
}

function Sections({ sections }: { sections: { sectionTitle: string; text?: string }[] }) {
  return (
    <>
      {sections.map((section, i) => (
        <React.Fragment key={i}>
          <h4>{section.sectionTitle}</h4>
          <MarkdownContent content={section.text ?? ""} patcher={withoutImages} dontUseContentFont />
        </React.Fragment>
      ))}
    </>
  );
}

/**
 * What the server has read from a problem link: first what tells whether it's the right problem, then everything the
 * private draft would get.
 */
export default function AiUrlReview({ review }: { review: AiUrlReviewData }) {
  const { judge, problemKey, canonicalUrl, resourceLabels, statement } = review;
  const { localizedContents, samples, judgeInfo } = statement;
  const [{ title, locale, contentSections }] = localizedContents;
  const texts = contentSections.filter(({ type }) => type === "Text");
  const isLimit = ({ sectionTitle }: { sectionTitle: string }) => standardSectionId(sectionTitle) === "limitsAndHints";
  const limits = texts.filter(isLimit);
  const explanation = (sample: number) =>
    contentSections.find(({ type, sampleId }) => type === "Sample" && sampleId === sample)?.text;
  return (
    <section className={style.urlReview}>
      <Header as="h3">
        {title}
        <Header.Subheader>
          <a href={canonicalUrl} target="_blank" rel="noopener noreferrer">
            {judgeName(judge)} {problemKey}
          </a>
        </Header.Subheader>
      </Header>
      <dl className={`${style.facts} ${style.shortFacts}`}>
        <dt>{aiText("语言", "Language")}</dt>
        <dd>{languageName(locale)}</dd>
        <dt>{aiText("题目类型", "Problem type")}</dt>
        <dd>{typeName(statement)}</dd>
        <dt>{aiText("时间限制", "Time limit")}</dt>
        <dd>
          {judgeInfo.timeLimit?.toLocaleString()} ms <small>({resourceLabels.time})</small>
        </dd>
        <dt>{aiText("内存限制", "Memory limit")}</dt>
        <dd>
          {judgeInfo.memoryLimit?.toLocaleString()} MiB <small>({resourceLabels.memory})</small>
        </dd>
        <dt>{aiText("输入输出", "Input and output")}</dt>
        <dd>{ioName(statement)}</dd>
        <dt>{aiText("样例", "Samples")}</dt>
        <dd>{samples.length}</dd>
      </dl>
      <details>
        <summary>{aiText("题面", "Statement")}</summary>
        <Sections sections={texts.filter(section => !isLimit(section))} />
      </details>
      {limits.length > 0 && (
        <details>
          <summary>{aiText("数据范围与提示", "Constraints and notes")}</summary>
          <Sections sections={limits} />
        </details>
      )}
      <details>
        <summary>{aiText(`样例（${samples.length} 组）`, `Samples (${samples.length})`)}</summary>
        {samples.map(({ inputData, outputData }, i) => (
          <div key={i} className={style.urlSample}>
            <SamplePart label={aiText(`输入 ${i + 1}`, `Input ${i + 1}`)} text={inputData} />
            <SamplePart label={aiText(`输出 ${i + 1}`, `Output ${i + 1}`)} text={outputData} />
            {explanation(i) && <MarkdownContent content={explanation(i)} patcher={withoutImages} dontUseContentFont />}
          </div>
        ))}
      </details>
      <p className={style.notes}>
        {aiText(
          "请与原页面核对。确认后，草稿与此处显示的内容完全一致。读取的页面不一定是原始出处。",
          "Compare it with the page. The draft gets exactly what is shown here. The page that was read isn't necessarily the original source."
        )}
      </p>
    </section>
  );
}
