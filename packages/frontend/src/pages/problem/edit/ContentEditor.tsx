import React, { useState } from "react";
import {
  Button,
  Checkbox,
  Dropdown,
  Form,
  Grid,
  Icon,
  Input,
  List,
  Menu,
  Message,
  Popup,
  Radio,
  Ref,
  Segment,
  TextArea
} from "semantic-ui-react";
import TextAreaAutoSize from "react-textarea-autosize";

import style from "./ProblemEditPage.module.less";

import { useLocalizer } from "@/utils/hooks";
import MarkdownContent from "@/markdown/MarkdownContent";
import { getMarkdownEditorFontClass } from "@/misc/fonts";
import { actsAsButton, keyboardMenu } from "@/utils/keyboard";
import { useProblemViewMarkdownContentPatcher } from "../view/ProblemViewPage";
import { EditStatement, SampleData } from "./SampleEditor";
import {
  addSection,
  changeSection,
  changeSectionType,
  changeTitle,
  Content,
  deleteSection,
  fillTemplate,
  keptLocales,
  keepLocale,
  linkSample,
  missingSections,
  moveSection,
  removeLocale,
  Sample,
  Section,
  Statement
} from "./statement";

interface SectionEditorProps {
  problemId: number;
  content: Content;
  index: number;
  samples: Sample[];
  preview: boolean;
  edit: EditStatement;
}

const SectionEditor: React.FC<SectionEditorProps> = ({ problemId, content, index, samples, edit, ...props }) => {
  const _ = useLocalizer("problem_edit");

  const [previewThis, setPreviewThis] = useState(false);
  const preview = previewThis || props.preview;

  const [refOptionsButton, setRefOptionsButton] = useState<HTMLElement>();

  const patcher = useProblemViewMarkdownContentPatcher(problemId);

  const { locale, contentSections } = content;
  const section = contentSections[index];
  const name = section.sectionTitle.trim() || _(".review.part.no_heading", { number: String(index + 1) });
  const change = (values: Partial<Section>) => edit(statement => changeSection(statement, locale, index, values));

  const textLabel =
    section.type === "Sample" ? _(".content_editor.sample_explanation") : _(".content_editor.section_content");
  const text = preview ? (
    <Segment basic>
      <MarkdownContent content={section.text ?? ""} patcher={patcher} />
    </Segment>
  ) : (
    <Form>
      <TextArea
        className={getMarkdownEditorFontClass()}
        as={TextAreaAutoSize}
        minRows={6}
        maxRows={16}
        value={section.text ?? ""}
        placeholder={textLabel}
        aria-label={`${name}: ${textLabel}`}
        onChange={(e, { value }) => change({ text: value as string })}
      />
    </Form>
  );

  const typeOption = (type: Section["type"], icon: "sticky note" | "sticky note outline", label: string) => ({
    key: type,
    text: (
      <>
        <Icon name={icon} />
        {label}
      </>
    ),
    value: type,
    onClick: () => edit(statement => changeSectionType(statement, locale, index, type))
  });

  return (
    <>
      <Menu attached="top" className={style.toolbarMenu}>
        <Menu.Item className={style.toolbarMenuInputItem}>
          <Input
            className={style.boldInput}
            fluid
            transparent
            placeholder={_(".content_editor.section_title")}
            aria-label={`${_(".content_editor.section_title")} ${index + 1}`}
            value={section.sectionTitle}
            onChange={(e, { value }) => change({ sectionTitle: value })}
          />
        </Menu.Item>
        <Menu.Menu position="right">
          <Menu.Item>
            <Checkbox
              fitted
              label={_(".content_editor.preview")}
              checked={preview}
              disabled={props.preview}
              onChange={(e, { checked }) => setPreviewThis(checked)}
            />
          </Menu.Item>
          {section.type === "Sample" && (
            <Dropdown
              item
              aria-label={_(".sample_editor.sample_id")}
              value={section.sampleId}
              options={[
                ...samples.map((sample, id) => ({
                  key: id,
                  text: id + 1,
                  value: id,
                  onClick: () => edit(statement => linkSample(statement, locale, index, id))
                })),
                {
                  key: "new",
                  text: (
                    <>
                      <Icon name="add" />
                      {_(".content_editor.new_sample")}
                    </>
                  ),
                  value: "new",
                  onClick: () => edit(statement => linkSample(statement, locale, index, null))
                }
              ]}
            />
          )}
          <Dropdown
            item
            closeOnChange
            className={style.sectionType}
            aria-label={_(".content_editor.section_type.label")}
            value={section.type}
            options={[
              typeOption("Text", "sticky note", _(".content_editor.section_type.text")),
              typeOption("Sample", "sticky note outline", _(".content_editor.section_type.sample"))
            ]}
          />
          <Dropdown
            {...keyboardMenu}
            aria-label={_("common.controls.add")}
            item
            closeOnChange
            icon="add"
            className={`icon ${style.toolbarMenuIconItem}`}
          >
            <Dropdown.Menu>
              <Dropdown.Item
                icon="arrow up"
                text={_(".content_editor.add_section.before_this_section")}
                onClick={() => edit(statement => addSection(statement, locale, index, section.type))}
              />
              <Dropdown.Item
                icon="arrow down"
                text={_(".content_editor.add_section.after_this_section")}
                onClick={() => edit(statement => addSection(statement, locale, index + 1, section.type))}
              />
            </Dropdown.Menu>
          </Dropdown>
          <Ref innerRef={setRefOptionsButton}>
            <Dropdown
              {...keyboardMenu}
              aria-label={_("common.controls.more_actions")}
              item
              icon="bars"
              className={`icon ${style.toolbarMenuIconItem}`}
            >
              <Dropdown.Menu>
                <Dropdown.Item
                  disabled={index === 0}
                  icon="angle double up"
                  text={_(".content_editor.section_options.move_up")}
                  onClick={() => edit(statement => moveSection(statement, locale, index, -1))}
                />
                <Dropdown.Item
                  disabled={index === contentSections.length - 1}
                  icon="angle double down"
                  text={_(".content_editor.section_options.move_down")}
                  onClick={() => edit(statement => moveSection(statement, locale, index, 1))}
                />
                <Popup
                  trigger={<Dropdown.Item icon="delete" text={_(".content_editor.section_options.delete")} />}
                  context={refOptionsButton}
                  content={
                    <Button
                      color="red"
                      content={_(".content_editor.section_options.confirm_delete")}
                      onClick={() => edit(statement => deleteSection(statement, locale, index))}
                    />
                  }
                  on="click"
                  position="bottom right"
                />
              </Dropdown.Menu>
            </Dropdown>
          </Ref>
        </Menu.Menu>
      </Menu>
      <Segment attached="bottom" className={style.sectionSegment} data-type={section.type}>
        {section.type === "Sample" ? (
          <Grid columns="equal" className={style.sampleEditorGrid}>
            <SampleData name={name} sample={samples[section.sampleId]} sampleId={section.sampleId} edit={edit} />
            <Grid.Row>
              <Grid.Column>{text}</Grid.Column>
            </Grid.Row>
          </Grid>
        ) : (
          <>
            {section.unlinked && <p className={style.hint}>{_(".content_editor.unlinked")}</p>}
            {text}
          </>
        )}
      </Segment>
    </>
  );
};

interface FillTemplateProps {
  statement: Statement;
  content: Content;
  edit: EditStatement;
}

/** Shows which standard sections are missing before it adds them */
const FillTemplate: React.FC<FillTemplateProps> = ({ statement, content: { locale }, edit }) => {
  const _ = useLocalizer("problem_edit.content_editor");
  const [open, setOpen] = useState(false);
  const missing = open ? missingSections(statement, locale) : [];
  return (
    <Popup
      trigger={
        <Menu.Item
          {...actsAsButton}
          as="a"
          icon="file alternate outline"
          title={_(".fill_template")}
          aria-label={_(".fill_template")}
          className={style.toolbarMenuIconItem}
        />
      }
      open={open}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
      content={
        missing.length ? (
          <div className={style.missingSections}>
            {_(".template_missing")}
            <List bulleted items={missing.map(section => section.sectionTitle)} />
            <Button
              color="green"
              content={_(".template_add")}
              onClick={() => {
                setOpen(false);
                edit(current => fillTemplate(current, locale));
              }}
            />
          </div>
        ) : (
          _(".template_complete")
        )
      }
      on="click"
      position="top right"
    />
  );
};

interface ContentEditorProps {
  problemId: number;
  statement: Statement;
  content: Content;
  /** Whether readers see this language when theirs is missing */
  isDefault: boolean;
  edit: EditStatement;
}

/** The statement in one language */
const ContentEditor: React.FC<ContentEditorProps> = ({ problemId, statement, content, isDefault, edit }) => {
  const _ = useLocalizer("problem_edit");

  const [preview, setPreview] = useState(false);

  const { locale } = content;
  const language = _(`language.${locale}`);
  if (content.removed)
    return (
      <Message warning className={style.removedLanguage}>
        <p>{_(".content_editor.removed", { language })}</p>
        <Button
          type="button"
          size="small"
          content={_(".content_editor.keep")}
          onClick={() => edit(current => keepLocale(current, locale))}
        />
      </Message>
    );

  const locales = keptLocales(statement);
  const isKept = locales.includes(locale),
    others = locales.some(other => other !== locale);
  return (
    <>
      {others && !isKept && <p className={style.hint}>{_(".content_editor.untouched")}</p>}
      <Menu attached="top" className={style.toolbarMenu}>
        <Menu.Item className={style.toolbarMenuInputItem}>
          <Input
            className={style.boldInput}
            fluid
            transparent
            maxLength={120}
            placeholder={_(".content_editor.title")}
            aria-label={`${language}: ${_(".content_editor.title")}`}
            value={content.title}
            onChange={(e, { value }) => edit(current => changeTitle(current, locale, value))}
          />
        </Menu.Item>
        <Menu.Menu position="right">
          <Menu.Item>
            <Checkbox
              label={_(".content_editor.preview_all")}
              checked={preview}
              onChange={(e, { checked }) => setPreview(checked)}
            />
          </Menu.Item>
          {others && isKept && (
            <Menu.Item>
              <Radio
                label={_(".content_editor.default")}
                checked={isDefault}
                onChange={() => edit(current => ({ ...current, defaultLocale: locale }))}
              />
            </Menu.Item>
          )}
          <FillTemplate statement={statement} content={content} edit={edit} />
          {others && isKept && (
            <Popup
              trigger={
                <Menu.Item
                  {...actsAsButton}
                  as="a"
                  icon="delete"
                  title={_(".content_editor.remove")}
                  aria-label={_(".content_editor.remove")}
                  className={style.toolbarMenuIconItem}
                />
              }
              content={
                <Button
                  color="red"
                  content={_(".content_editor.confirm_remove", { language })}
                  onClick={() => edit(current => removeLocale(current, locale))}
                />
              }
              on="click"
              position="top right"
            />
          )}
        </Menu.Menu>
      </Menu>
      {content.contentSections.map((section, index) => (
        <SectionEditor
          key={section.uuid}
          problemId={problemId}
          content={content}
          index={index}
          samples={statement.samples}
          preview={preview}
          edit={edit}
        />
      ))}
      {!content.contentSections.length && (
        <Segment attached="bottom" textAlign="center">
          <Button
            type="button"
            icon="add"
            content={_(".content_editor.add_first_section")}
            onClick={() => edit(current => addSection(current, locale, 0, "Text"))}
          />
        </Segment>
      )}
    </>
  );
};
export default ContentEditor;
