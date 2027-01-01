/**
 * The standard sections of a problem statement: one order and one set of headings for the statement editor, package
 * imports and AI translation. Saved statements hold free-form headings and no IDs. `standardSectionId` recognizes the
 * usual ones in both languages.
 */
export type StatementLocale = "zh_CN" | "en_US";
export type StandardSectionId = "description" | "input" | "output" | "sample" | "limitsAndHints";

interface StandardSection {
  id: StandardSectionId;
  heading: Record<StatementLocale, string>;
  /** Other headings of the same meaning, as `headingKey` writes them */
  aliases: string[];
}

export const standardSections: readonly StandardSection[] = [
  {
    id: "description",
    heading: { zh_CN: "题目描述", en_US: "Description" },
    aliases: ["problemdescription", "problemstatement", "statement", "problem", "task", "题目说明", "题面", "描述"]
  },
  {
    id: "input",
    heading: { zh_CN: "输入格式", en_US: "Input" },
    aliases: ["inputformat", "inputspecification", "inputdescription", "输入", "输入说明", "输入描述"]
  },
  {
    id: "output",
    heading: { zh_CN: "输出格式", en_US: "Output" },
    aliases: ["outputformat", "outputspecification", "outputdescription", "输出", "输出说明", "输出描述"]
  },
  {
    id: "sample",
    heading: { zh_CN: "样例", en_US: "Sample" },
    aliases: ["samples", "example", "examples", "示例"]
  },
  {
    id: "limitsAndHints",
    heading: { zh_CN: "数据范围与提示", en_US: "Limits And Hints" },
    aliases: [
      ...["limit", "limits", "constraint", "constraints", "hint", "hints", "note", "notes", "explanation", "datarange"],
      ...["数据范围", "数据范围和提示", "数据规模", "数据规模与约定", "限制", "限制与提示", "范围与提示"],
      ...["limitandhint", "limitandhints", "limitsandhint"],
      ...["提示", "说明", "说明提示", "备注"]
    ]
  }
];

/** A heading without its number, punctuation, spaces and case */
export function headingKey(heading: string): string {
  return heading
    .normalize("NFKC")
    .trim()
    .replace(/^(?:\d+|[一二三四五六七八九十]+)[.、．)）]\s*/, "")
    .replace(/[\s*_#`~:：()[\]【】（）「」{}&/\\-]/g, "")
    .toLowerCase();
}

const idsByKey = new Map<string, StandardSectionId>();
for (const { id, heading, aliases } of standardSections)
  for (const key of [...Object.values(heading).map(headingKey), ...aliases]) idsByKey.set(key, id);

/** The standard section that this heading stands for, in either language */
export function standardSectionId(heading: string): StandardSectionId | undefined {
  return idsByKey.get(headingKey(heading).replace(/^(sample|example|样例|示例)\d+$/, "$1"));
}

export interface TemplateSection {
  id: StandardSectionId;
  type: "Text" | "Sample";
  sectionTitle: string;
  sampleId?: number;
}

/** The heading of a sample's section. Samples are numbered once there is more than one. */
export function sampleHeading(locale: StatementLocale, sampleId: number, sampleCount: number): string {
  const { heading } = standardSections.find(({ id }) => id === "sample")!;
  return sampleCount > 1 ? `${heading[locale]} ${sampleId + 1}` : heading[locale];
}

/** The sections of a statement with this many samples, in order: every sample has its own */
export function statementTemplate(locale: StatementLocale, sampleCount: number): TemplateSection[] {
  return standardSections.flatMap(({ id, heading }): TemplateSection[] =>
    id === "sample"
      ? Array.from({ length: sampleCount }, (_, sampleId) => ({
          id,
          type: "Sample",
          sectionTitle: sampleHeading(locale, sampleId, sampleCount),
          sampleId
        }))
      : [{ id, type: "Text", sectionTitle: heading[locale] }]
  );
}
