import React from "react";
import { Icon, Label } from "semantic-ui-react";
import { observer } from "mobx-react";

import style from "./TraditionalProblemView.module.less";

import { useLocalizer } from "@/utils/hooks";
import { CodeLanguage } from "@/interfaces/CodeLanguage";
import SourceEditor from "@/components/SourceEditor";

import { JudgeInfoTraditional } from "../../judge-settings/types/TraditionalProblemEditor";
import { ProblemTypeLabelsProps, ProblemTypeSubmitViewProps, ProblemTypeView } from "../common/interface";
import SubmitViewFrame from "../common/SubmitViewFrame";
import CodeLanguageAndOptions from "../common/CodeLanguageAndOptions";
import { getLimit, hasAnySubtaskTestcase } from "../common";

type TraditionalProblemLabelsProps = ProblemTypeLabelsProps<JudgeInfoTraditional>;

const TraditionalProblemLabels: React.FC<TraditionalProblemLabelsProps> = React.memo(props => {
  const _ = useLocalizer("problem");

  const timeLimit = getLimit(props.judgeInfo, "timeLimit");
  const memoryLimit = getLimit(props.judgeInfo, "memoryLimit");
  const fileIo =
    props.judgeInfo && (props.judgeInfo as { fileIo: { inputFilename: string; outputFilename: string } }).fileIo;

  return (
    <>
      {timeLimit && (
        <Label size={props.size} color="pink">
          <Icon name="clock" />
          {timeLimit + " ms"}
        </Label>
      )}
      {memoryLimit && (
        <Label size={props.size} color="blue">
          <Icon name="microchip" />
          {memoryLimit + " MiB"}
        </Label>
      )}
      {fileIo && (
        // The file names a statement may not mention: shown in full, since a phone has no hover to reveal them
        <Label size={props.size} color="orange" className={style.fileIo}>
          <Icon name="file" />
          {_(`.fileio.fileio`)}: <code>{fileIo.inputFilename}</code> / <code>{fileIo.outputFilename}</code>
        </Label>
      )}
    </>
  );
});

interface SubmissionContent {
  language: CodeLanguage;
  code: string;
  compileAndRunOptions: any;
  skipSamples?: boolean;
}

type TraditionalProblemSubmitViewProps = ProblemTypeSubmitViewProps<JudgeInfoTraditional, SubmissionContent>;

let TraditionalProblemSubmitView: React.FC<TraditionalProblemSubmitViewProps> = props => {
  return (
    <>
      <SubmitViewFrame
        {...props}
        showSkipSamples={props.judgeInfo.runSamples}
        mainContent={
          <SubmitViewFrame.EditorWrapper>
            <SourceEditor
              language={props.submissionContent.language}
              value={props.submissionContent.code}
              onChange={newValue => props.onUpdateSubmissionContent("code", newValue)}
            />
          </SubmitViewFrame.EditorWrapper>
        }
        sidebarContent={
          <>
            <CodeLanguageAndOptions objectPath="" {...props} />
          </>
        }
        submitDisabled={!props.submissionContent.code}
      />
    </>
  );
};

TraditionalProblemSubmitView = observer(TraditionalProblemSubmitView);

const traditionalProblemViews: ProblemTypeView<JudgeInfoTraditional> = {
  Labels: TraditionalProblemLabels,
  SubmitView: TraditionalProblemSubmitView,
  getDefaultSubmissionContent: () =>
    Object.assign(
      {
        code: ""
      },
      CodeLanguageAndOptions.getDefault()
    ),
  isSubmittable: hasAnySubtaskTestcase,
  enableStatistics: () => true
};

export default traditionalProblemViews;
