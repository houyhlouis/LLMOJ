import React, { useState } from "react";
import { Button, Dropdown, Message, Table } from "semantic-ui-react";
import { observer } from "mobx-react";

import style from "./SubtasksEditor.module.less";

import { useLocalizer } from "@/utils/hooks";
import { resolvePairing, TestcaseFilePair } from "@judge-protocol/testcase-pairing";
import { DetectedTestcases } from "./detect-testcases";

interface AmbiguousTestcasesProps extends DetectedTestcases {
  onChoose: (pairs: TestcaseFilePair[]) => void;
}

/** The chosen counterpart of each file, null to leave the file out; a file without a choice isn't there yet */
type Choices = Record<string, string | null>;

const LEAVE_OUT = "";
const extensionOf = (filename: string) => (filename.match(/\.[^.]+$/) || [""])[0].toLowerCase();

// Test data whose files can be paired in more than one way: asks which, and makes explicit test cases of the answers
let AmbiguousTestcases: React.FC<AmbiguousTestcasesProps> = props => {
  const _ = useLocalizer("problem_judge_settings");
  const { ambiguous } = props.pairing;
  const inputsLead = props.options.direction === "inputToOutput";

  const [choices, setChoices] = useState<Choices>({});

  // Choosing one kind of answer file for every set at once, where each set has exactly one of that kind
  const sets = new Map<string, typeof ambiguous>();
  for (const entry of ambiguous) sets.set(entry.group, [...(sets.get(entry.group) || []), entry]);
  function choicesOfKind(extension: string): Choices | null {
    const result: Choices = {};
    for (const files of sets.values()) {
      if (inputsLead) {
        const answers = files[0].candidates.filter(name => extensionOf(name) === extension);
        if (files.length !== 1 || answers.length !== 1) return null;
        result[files[0].file] = answers[0];
      } else {
        const answers = files.filter(({ file }) => extensionOf(file) === extension);
        if (answers.length !== 1 || answers[0].candidates.length !== 1) return null;
        for (const { file } of files) result[file] = file === answers[0].file ? answers[0].candidates[0] : null;
      }
    }
    return result;
  }
  const answers = inputsLead ? ambiguous.flatMap(({ candidates }) => candidates) : ambiguous.map(({ file }) => file);
  const kinds = [...new Set(answers.map(extensionOf))]
    .map(extension => ({ extension, choices: choicesOfKind(extension) }))
    .filter(kind => kind.choices);

  const complete = ambiguous.every(({ file }) => choices[file] !== undefined);
  const pairs = complete ? resolvePairing(props.pairing, choices, props.options) : [];

  return (
    <Message warning className={style.ambiguous}>
      <Message.Header content={_(".subtasks.ambiguous.header")} />
      <p>{_(".subtasks.ambiguous.description")}</p>
      {kinds.length > 0 && (
        <div className={style.ambiguousForAll}>
          {kinds.map(kind => (
            <Button
              key={kind.extension}
              size="mini"
              content={_(".subtasks.ambiguous.choose_for_all", { extension: kind.extension })}
              onClick={() => setChoices(kind.choices)}
            />
          ))}
        </div>
      )}
      <Table compact="very" celled unstackable fixed>
        <Table.Header>
          <Table.Row>
            <Table.HeaderCell
              content={_(inputsLead ? ".subtasks.testcase.input_file" : ".subtasks.testcase.output_file")}
            />
            <Table.HeaderCell
              content={_(inputsLead ? ".subtasks.testcase.output_file" : ".subtasks.testcase.input_file")}
            />
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {ambiguous.map(({ file, candidates }) => (
            <Table.Row key={file}>
              <Table.Cell className={style.ambiguousFile} content={file} />
              <Table.Cell>
                <Dropdown
                  fluid
                  selection
                  aria-label={_(".subtasks.ambiguous.choose", { file })}
                  placeholder={_(".subtasks.ambiguous.placeholder")}
                  value={choices[file] === undefined ? undefined : (choices[file] ?? LEAVE_OUT)}
                  options={[
                    ...candidates.map(name => ({ key: name, value: name, text: name })),
                    { key: LEAVE_OUT, value: LEAVE_OUT, text: _(".subtasks.ambiguous.leave_out") }
                  ]}
                  onChange={(event, { value }) =>
                    setChoices(previous => ({ ...previous, [file]: value === LEAVE_OUT ? null : (value as string) }))
                  }
                />
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      <Button
        primary
        disabled={pairs.length === 0}
        content={_(".subtasks.ambiguous.use")}
        onClick={() => props.onChoose(pairs)}
      />
    </Message>
  );
};

AmbiguousTestcases = observer(AmbiguousTestcases);

export default AmbiguousTestcases;
