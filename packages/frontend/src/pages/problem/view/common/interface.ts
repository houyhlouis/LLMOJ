import { SemanticSIZES } from "semantic-ui-react";

export interface ProblemTypeLabelsProps<JudgeInfo> {
  size: SemanticSIZES;
  judgeInfo: JudgeInfo;
}

export interface ProblemTypeSubmitViewProps<JudgeInfo, SubmissionContent = object> {
  judgeInfo: JudgeInfo;
  lastSubmission: ApiTypes.ProblemLastSubmissionDto;

  inSubmitView: boolean;
  pendingSubmit: boolean;
  submissionContent: SubmissionContent;

  onCloseSubmitView: () => void;
  onUpdateSubmissionContent: (path: string, value: unknown) => void;
  /** `asNew` sends another attempt although an earlier one may have been received */
  onSubmit: (onGetSubmitFile?: () => Promise<Blob>, asNew?: boolean) => Promise<void>;
  /** What became of a submission whose reply got lost; shown below the submit button */
  receiptStatus: (sendAsNew: () => void) => React.ReactNode;
}

export interface ProblemTypeView<JudgeInfo, SubmissionContent = object> {
  Labels: React.FC<ProblemTypeLabelsProps<JudgeInfo>>;
  SubmitView: React.FC<ProblemTypeSubmitViewProps<JudgeInfo, SubmissionContent>>;
  getDefaultSubmissionContent: () => SubmissionContent;
  isSubmittable: (judgeInfo: JudgeInfo) => boolean;
  enableStatistics: () => boolean;
}
