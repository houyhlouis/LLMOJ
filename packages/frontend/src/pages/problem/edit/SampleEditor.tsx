import React, { useRef } from "react";
import { Button, Dropdown, Form, Grid, Input, List, Menu, Popup, Ref, Segment, TextArea } from "semantic-ui-react";

import style from "./ProblemEditPage.module.less";

import localeMeta from "@/locales/meta";
import { useLocalizer } from "@/utils/hooks";
import { actsAsButton, keyboardMenu } from "@/utils/keyboard";
import { addSample, changeSample, deleteSample, moveSample, Sample, sampleReferences, Statement } from "./statement";

/** Runs one of the functions of ./statement on the statement */
export type EditStatement = (update: (statement: Statement) => Statement) => void;

interface SampleDataProps {
  /** What the fields belong to, for screen readers */
  name: string;
  sample: Sample;
  sampleId: number;
  edit: EditStatement;
}

/** The input and output of a sample. All languages share it. */
export const SampleData: React.FC<SampleDataProps> = ({ name, sample, sampleId, edit }) => {
  const _ = useLocalizer("problem_edit.content_editor");

  const field = (key: "inputData" | "outputData", label: string) => (
    <Grid.Column>
      <Form>
        <TextArea
          className="monospace"
          rows={4}
          value={sample[key]}
          placeholder={label}
          aria-label={`${name}: ${label}`}
          onChange={(e, { value }) => edit(statement => changeSample(statement, sampleId, { [key]: value as string }))}
        />
      </Form>
    </Grid.Column>
  );
  return (
    <Grid.Row>
      {field("inputData", _(".sample_input"))}
      {field("outputData", _(".sample_output"))}
    </Grid.Row>
  );
};

interface SampleEditorProps {
  statement: Statement;
  sampleId: number;
  /** Of all samples, so that it is counted only once for the whole list */
  references: ReturnType<typeof sampleReferences>;
  edit: EditStatement;
}

const SampleEditor: React.FC<SampleEditorProps> = ({ statement, sampleId, references, edit }) => {
  const _ = useLocalizer("problem_edit");

  const refOptionsButton = useRef(null);

  const name = _(".sample_editor.name", { number: String(sampleId + 1) });
  const warnings = references
    .map(({ locale, counts }) => ({ language: localeMeta[locale].name, count: counts[sampleId] }))
    .filter(({ count }) => count !== 1);

  return (
    <>
      <Menu attached="top" className={`${style.toolbarMenu} ${style.sampleToolbar}`}>
        <Menu.Item className={style.toolbarMenuInputItem}>
          <Input
            className={style.boldInput}
            fluid
            transparent
            placeholder={_(".sample_editor.sample_id")}
            aria-label={_(".sample_editor.sample_id")}
            value={sampleId + 1}
            readOnly
          />
        </Menu.Item>
        <Menu.Menu position="right">
          {warnings.length > 0 && (
            <Popup
              trigger={
                <Menu.Item
                  {...actsAsButton}
                  as="a"
                  icon="warning sign"
                  aria-label={_(".sample_editor.warning.label")}
                  className={style.toolbarMenuIconItem}
                />
              }
              on={["hover", "click"]}
              position="top right"
              content={
                <List bulleted className={style.sampleWarningMessage}>
                  {warnings.map(({ language, count }) => (
                    <List.Item key={language}>
                      {count === 0
                        ? _(".sample_editor.warning.not_referenced", { language })
                        : _(".sample_editor.warning.multiple_references", { language, referenceCount: String(count) })}
                    </List.Item>
                  ))}
                </List>
              }
            />
          )}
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
                text={_(".sample_editor.add_sample.before_this_sample")}
                onClick={() => edit(current => addSample(current, sampleId))}
              />
              <Dropdown.Item
                icon="arrow down"
                text={_(".sample_editor.add_sample.after_this_sample")}
                onClick={() => edit(current => addSample(current, sampleId + 1))}
              />
            </Dropdown.Menu>
          </Dropdown>
          <Ref innerRef={refOptionsButton}>
            <Dropdown
              {...keyboardMenu}
              aria-label={_("common.controls.more_actions")}
              item
              icon="bars"
              className={`icon ${style.toolbarMenuIconItem}`}
            >
              <Dropdown.Menu>
                <Dropdown.Item
                  disabled={sampleId === 0}
                  icon="angle double up"
                  text={_(".sample_editor.options.move_up")}
                  onClick={() => edit(current => moveSample(current, sampleId, -1))}
                />
                <Dropdown.Item
                  disabled={sampleId === statement.samples.length - 1}
                  icon="angle double down"
                  text={_(".sample_editor.options.move_down")}
                  onClick={() => edit(current => moveSample(current, sampleId, 1))}
                />
                <Popup
                  trigger={<Dropdown.Item icon="delete" text={_(".sample_editor.options.delete")} />}
                  context={refOptionsButton}
                  content={
                    <Button
                      color="red"
                      content={_(".sample_editor.options.confirm_delete")}
                      onClick={() => edit(current => deleteSample(current, sampleId))}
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
      <Segment attached="bottom" className={style.sectionSegment}>
        <Grid columns="equal" className={style.sampleEditorGrid}>
          <SampleData name={name} sample={statement.samples[sampleId]} sampleId={sampleId} edit={edit} />
        </Grid>
      </Segment>
    </>
  );
};
export default SampleEditor;
