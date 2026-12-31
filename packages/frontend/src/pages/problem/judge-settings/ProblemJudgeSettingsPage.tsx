import React, { useEffect, useState } from "react";
import { Dropdown, Grid, Header, Popup, Button, Form, Loader, Message, Modal } from "semantic-ui-react";
import { observer } from "mobx-react";
import yaml from "js-yaml";
import { v4 as uuid } from "uuid";
import cloneDeep from "lodash/cloneDeep";

import style from "./ProblemJudgeSettingsPage.module.less";

import api from "@/api";
import { appState } from "@/appState";
import { useLocalizer, useDialog, useConfirmNavigation, useNavigationChecked } from "@/utils/hooks";
import toast from "@/utils/toast";
import CodeEditor from "@/components/LazyCodeEditor";
import { HighlightedCodeBox } from "@/components/CodeBox";
import { defineRoute, RouteError } from "@/AppRouter";
import { ProblemType } from "@/interfaces/ProblemType";
import { ProblemTypeEditorComponent } from "./common/interface";
import { findAllocationError } from "./common/allocation";
import { getProblemIdString, getProblemUrl } from "../utils";
import { JudgeDataReport, JudgeDataReportView } from "@/components/JudgeDataReport";
import { callProblemAction, ProblemActionError } from "../files/testDataArchive";
import { aiText } from "@/pages/ai/api";
import { makeToBeLocalizedText } from "@/locales";

function getProblem(idType: "id" | "displayId", id: number) {
  return api.problem.getProblem({
    [idType]: id,
    judgeInfo: true,
    testData: true,
    permissionOfCurrentUser: true
  });
}

async function fetchData(idType: "id" | "displayId", id: number) {
  const { requestError, response } = await getProblem(idType, id);

  if (requestError) throw new RouteError(requestError, { showRefresh: true, showBack: true });
  else if (response.error)
    throw new RouteError(makeToBeLocalizedText(`problem_judge_settings.error.${response.error}`));

  return response;
}

interface ProblemJudgeSettingsPageProps {
  problem: ApiTypes.GetProblemResponseDto;
  idType?: "id" | "displayId";
  ProblemTypeEditorComponent: ProblemTypeEditorComponent;
}

let ProblemJudgeSettingsPage: React.FC<ProblemJudgeSettingsPageProps> = props => {
  const _ = useLocalizer("problem_judge_settings");
  const navigation = useNavigationChecked();

  const idString = getProblemIdString(props.problem.meta);

  useEffect(() => {
    appState.enterNewPage(`${_(".title")} ${idString}`, "problem_set");
  }, [appState.locale, props.problem]);

  const ProblemTypeEditorComponent = props.ProblemTypeEditorComponent;

  // What the form is an edit of: a save that finds something else stored is refused as a conflict
  const [base, setBase] = useState({
    revision: props.problem.judgeInfoRevision,
    testData: props.problem.testData
  });

  function parseJudgeInfo(raw: any, testData = base.testData) {
    return ProblemTypeEditorComponent.parseJudgeInfo(raw, testData);
  }

  function normalizeJudgeInfo(judgeInfo: unknown) {
    const cloned = cloneDeep(judgeInfo);
    ProblemTypeEditorComponent.normalizeJudgeInfo(cloned);
    return cloned;
  }

  const [judgeInfo, setJudgeInfo] = useState(parseJudgeInfo(props.problem.judgeInfo));
  const [submittable, setSubmittable] = useState(props.problem.submittable);

  // Unmount and remount the editor after each time the judge info is edited raw by source
  const [editorUuid, setEditorUuid] = useState(uuid());

  const [pending, setPending] = useState(false);
  const [modified, setModified] = useConfirmNavigation();

  function onUpdate(deltaOrReducer: unknown | ((judgeInfo: unknown) => Partial<unknown>), isNotByUser?: boolean) {
    if (pending) return;
    if (!isNotByUser) setModified(true);

    setJudgeInfo(judgeInfo =>
      Object.assign({}, judgeInfo, typeof deltaOrReducer === "function" ? deltaOrReducer(judgeInfo) : deltaOrReducer)
    );
  }

  function onBackToProblem() {
    setModified(false);
    navigation.navigate(getProblemUrl(props.problem.meta, { use: props.idType }));
  }

  const [validation, setValidation] = useState<JudgeDataReport>(null),
    [validating, setValidating] = useState(false);

  // Shows what the judge would do with the settings as edited (not saved) and the current files. Changes nothing.
  async function onValidate() {
    if (validating) return;
    setValidating(true);
    try {
      const response = await callProblemAction("validateJudgeData", {
        problemId: props.problem.meta.id,
        judgeInfo: normalizeJudgeInfo(judgeInfo),
        submittable
      });
      setValidation(response.report);
    } catch (e) {
      toast.error(
        e instanceof ProblemActionError
          ? e.response?.requestError
            ? e.response.requestError(_)
            : _(`.error.${e.code}`)
          : String(e)
      );
    } finally {
      setValidating(false);
    }
  }

  async function onSubmit(expectedRevision: string) {
    if (pending) return;

    const normalized = normalizeJudgeInfo(judgeInfo);
    const allocationError = findAllocationError(normalized);
    if (allocationError) {
      toast.error(_(`.error.INVALID_JUDGE_INFO.${allocationError[0]}`, allocationError));
      return;
    }

    setPending(true);

    const { requestError, response } = await api.problem.updateProblemJudgeInfo({
      problemId: props.problem.meta.id,
      judgeInfo: normalized as {},
      submittable,
      expectedRevision
    });

    if (requestError) {
      toast.error(requestError(_));
    } else if (response.error === "JUDGE_INFO_CONFLICT") {
      setConflict(response.conflict);
      conflictDialog.open();
      loadSaved();
    } else if (response.error) {
      if (response.error === "INVALID_JUDGE_INFO") {
        toast.error(_(`.error.INVALID_JUDGE_INFO.${response.judgeInfoError[0]}`, response.judgeInfoError));
      } else {
        toast.error(_(`.error.${response.error}`));
      }
    } else {
      toast.success(_(".submit_success"));
      setBase(base => ({ ...base, revision: response.judgeInfoRevision }));
      setModified(false);
    }

    setPending(false);
  }

  // Someone changed the problem while it was edited here. Nothing was saved: the setter compares what is saved now with
  // the form, then drops the form or saves it on top of exactly the settings shown.
  const [conflict, setConflict] = useState<ApiTypes.UpdateProblemJudgeInfoResponseDto["conflict"]>(null);
  const [saved, setSaved] = useState<ApiTypes.GetProblemResponseDto>(null);
  const [savedError, setSavedError] = useState<string>(null);

  async function loadSaved() {
    setSaved(null);
    setSavedError(null);
    const { requestError, response } = await getProblem("id", props.problem.meta.id);
    if (requestError) setSavedError(requestError(_));
    else if (response.error) setSavedError(_(`.error.${response.error}`));
    else setSaved(response);
  }

  function onReload() {
    setModified(false);
    navigation.refresh();
  }

  function onSaveOverSaved() {
    conflictDialog.close();
    // The form now edits the settings that were shown, whatever the server answers
    setBase({ revision: saved.judgeInfoRevision, testData: saved.testData });
    onSubmit(saved.judgeInfoRevision);
  }

  // The form belongs to the type it was opened with
  const typeChanged = saved ? saved.meta.type !== props.problem.meta.type : conflict?.changed.includes("type");
  const conflictDialog = useDialog(
    {},
    () => <Header icon="exchange" content={_(".conflict.header")} />,
    () => (
      <>
        <p>{_(".conflict.description")}</p>
        <ul>
          {conflict.changed.map(changed => (
            <li key={changed}>
              {_(`.conflict.changed.${changed}`, { type: _(`problem.type.${conflict.currentType}`) })}
            </li>
          ))}
        </ul>
        {typeChanged && <Message warning content={_(".conflict.type_changed")} />}
        {savedError ? (
          <Message error>
            <p>{_(".conflict.load_failed", { message: savedError })}</p>
            <Button content={_(".conflict.retry")} onClick={loadSaved} />
          </Message>
        ) : (
          <div className={style.versions}>
            {saved ? (
              <HighlightedCodeBox
                segmentClassName={style.versionSegment}
                title={_(".conflict.saved_now")}
                code={yaml.dump(
                  typeChanged ? saved.judgeInfo : normalizeJudgeInfo(parseJudgeInfo(saved.judgeInfo, saved.testData))
                )}
                language="yaml"
              />
            ) : (
              <Loader active inline="centered" content={_(".conflict.loading")} />
            )}
            <HighlightedCodeBox
              segmentClassName={style.versionSegment}
              title={_(".conflict.yours")}
              code={yaml.dump(normalizeJudgeInfo(judgeInfo))}
              language="yaml"
            />
          </div>
        )}
      </>
    ),
    () => (
      <>
        <Button content={_(".conflict.keep_editing")} onClick={() => conflictDialog.close()} />
        <Popup
          trigger={<Button negative content={_(".conflict.reload")} />}
          content={<Button negative content={_(".conflict.confirm_reload")} onClick={onReload} />}
          position="top center"
          on="click"
        />
        <Button
          primary
          disabled={!saved || typeChanged}
          content={_(".conflict.save_yours")}
          onClick={onSaveOverSaved}
        />
      </>
    )
  );

  const [editRawEditorValue, setEditRawEditorValue] = useState(yaml.dump(normalizeJudgeInfo(judgeInfo)));
  const [editRowEditorModified, setEditRowEditorModified] = useConfirmNavigation();
  const [editRawEditorErrorMessage, setEditRawEditorErrorMessage] = useState("");
  function closeEditRawDialog() {
    setEditRowEditorModified(false);
    editRawDialog.close();
  }
  const editRawDialog = useDialog(
    {},
    <Header icon="code" content={_(".edit_raw.edit_raw")} />,
    <>
      {editRawEditorErrorMessage && (
        <Message
          className={style.dialogMessage}
          error
          header={_(".edit_raw.parse_error")}
          content={
            <p>
              <code>{editRawEditorErrorMessage.trimEnd()}</code>
            </p>
          }
        />
      )}
      <CodeEditor
        className={style.codeEditor}
        value={editRawEditorValue}
        language="yaml"
        onChange={value => {
          setEditRowEditorModified(true);
          setEditRawEditorValue(value);
        }}
      />
    </>,
    <>
      <Popup
        trigger={
          <Button content={_(".edit_raw.cancel")} onClick={() => !editRowEditorModified && closeEditRawDialog()} />
        }
        content={<Button negative content={_(".edit_raw.confirm_cancel")} onClick={() => closeEditRawDialog()} />}
        disabled={!editRowEditorModified}
        position="top center"
        on="click"
      />
      <Button
        positive
        content={_(".edit_raw.ok")}
        onClick={() => {
          try {
            const parsed = parseJudgeInfo(yaml.load(editRawEditorValue));
            setJudgeInfo(parsed);
            setModified(true);
            setEditorUuid(uuid());
            closeEditRawDialog();
          } catch (e) {
            setEditRawEditorErrorMessage(e.message);
          }
        }}
      />
    </>
  );

  const [newType, setNewType] = useState(props.problem.meta.type as ProblemType);
  const [switchProblemPopupOpen, setSwitchProblemPopupOpen] = useState(false);
  async function onChangeType() {
    if (pending) return;
    setPending(true);

    if (newType === props.problem.meta.type) return;

    const { requestError, response } = await api.problem.changeProblemType({
      problemId: props.problem.meta.id,
      type: newType
    });
    setSwitchProblemPopupOpen(false);
    if (requestError) {
      toast.error(requestError(_));
    } else if (response.error) {
      toast.error(_(`.error.${response.error}`));
    } else {
      toast.success(_(".switch_type_success"));
      navigation.refresh();
    }

    setPending(false);
  }

  return (
    <>
      {editRawDialog.element}
      {conflictDialog.element}
      <Modal open={!!validation} size="large" onClose={() => setValidation(null)}>
        <Modal.Header>{aiText("评测数据检查", "Judge data check")}</Modal.Header>
        <Modal.Content scrolling>{validation && <JudgeDataReportView report={validation} />}</Modal.Content>
        <Modal.Actions>
          <Button content={aiText("关闭", "Close")} onClick={() => setValidation(null)} />
        </Modal.Actions>
      </Modal>
      <Grid stackable>
        <Grid.Row>
          <Grid.Column width={7}>
            <div className={style.leftContainer}>
              <div className={style.header}>
                <Header className="withIcon" icon="setting" as="h1" content={_(".header") + " " + idString} />
                <Popup
                  trigger={
                    <Button
                      className={style.backButton}
                      disabled={pending}
                      content={_(".back_to_problem")}
                      onClick={() => !modified && onBackToProblem()}
                    />
                  }
                  // It's safe to redirect if not modified, don't confirm
                  disabled={!modified}
                  content={<Button negative content={_(".confirm_back_to_problem")} onClick={onBackToProblem} />}
                  on="click"
                  position="bottom center"
                />
                <Button
                  className={style.submitButton}
                  loading={validating}
                  disabled={!props.problem.permissionOfCurrentUser.includes("Modify")}
                  content={aiText("检查评测数据", "Validate judge data")}
                  onClick={onValidate}
                />
                <Button
                  className={style.submitButton}
                  primary
                  loading={pending}
                  disabled={!props.problem.permissionOfCurrentUser.includes("Modify")}
                  content={
                    props.problem.permissionOfCurrentUser.includes("Modify") ? _(".submit") : _(".no_submit_permission")
                  }
                  onClick={() => onSubmit(base.revision)}
                />
              </div>
              <HighlightedCodeBox
                className={style.yamlCodeBox}
                segmentClassName={style.yamlSegment}
                code={yaml.dump(normalizeJudgeInfo(judgeInfo))}
                language="yaml"
              >
                <Button
                  className="icon labeled"
                  id={style.buttonEditRaw}
                  icon="code"
                  content={_(".edit_raw.edit_raw")}
                  onClick={() => {
                    setEditRawEditorErrorMessage("");
                    setEditRawEditorValue(yaml.dump(normalizeJudgeInfo(judgeInfo)));
                    editRawDialog.open();
                  }}
                />
              </HighlightedCodeBox>
            </div>
          </Grid.Column>
          <Grid.Column width={9}>
            {base.testData?.length === 0 && (
              <Message
                warning
                visible
                size="small"
                content={aiText(
                  "尚无测试数据。使用此题前，请上传或生成数据并验证评测设置。",
                  "There are no test data files. Add or generate data and verify judging settings before use."
                )}
              />
            )}
            <Form className={style.problemTypeForm}>
              <Form.Group inline>
                <Form.Field inline width={16} className={style.field}>
                  <label className={style.label}>{_(".problem_type")}</label>
                  <Dropdown
                    className={style.dropdown}
                    selection
                    value={newType}
                    options={Object.values(ProblemType).map(type => ({
                      key: type,
                      value: type,
                      text: _(`problem.type.${type}`)
                    }))}
                    onChange={(e, { value }) => setNewType(value as ProblemType)}
                  />
                  <Popup
                    trigger={
                      <Button
                        disabled={pending || newType === props.problem.meta.type}
                        className={style.switchButton}
                        content={_(".switch_type")}
                      />
                    }
                    content={<Button negative content={_(".confirm_switch_type")} onClick={onChangeType} />}
                    open={switchProblemPopupOpen}
                    onOpen={() => setSwitchProblemPopupOpen(true)}
                    onClose={() => setSwitchProblemPopupOpen(false)}
                    position="top center"
                    on="click"
                  />
                </Form.Field>
                <Form.Checkbox
                  inline
                  toggle
                  className={style.submittable}
                  label={_(".submittable")}
                  checked={submittable}
                  onChange={(e, { checked }) => {
                    setModified(true);
                    setSubmittable(checked);
                  }}
                />
              </Form.Group>
            </Form>
            <ProblemTypeEditorComponent
              key={editorUuid}
              pending={pending}
              judgeInfo={judgeInfo}
              testData={base.testData}
              onUpdateJudgeInfo={onUpdate}
            />
          </Grid.Column>
        </Grid.Row>
      </Grid>
    </>
  );
};

ProblemJudgeSettingsPage = observer(ProblemJudgeSettingsPage);

async function getProblemTypeEditorComponent(type: ProblemType): Promise<ProblemTypeEditorComponent> {
  return (
    await (() => {
      switch (type) {
        case ProblemType.Traditional:
          return import("./types/TraditionalProblemEditor");
        case ProblemType.Interaction:
          return import("./types/InteractionProblemEditor");
        case ProblemType.Communication:
          return import("./types/CommunicationProblemEditor");
        case ProblemType.SubmitAnswer:
          return import("./types/SubmitAnswerProblemEditor");
      }
    })()
  ).default;
}

export default {
  byId: defineRoute(async request => {
    const id = parseInt(request.params["id"]);
    const problem = await fetchData("id", id);

    return (
      <ProblemJudgeSettingsPage
        key={uuid()}
        idType="id"
        problem={problem}
        ProblemTypeEditorComponent={await getProblemTypeEditorComponent(problem.meta.type as ProblemType)}
      />
    );
  }),
  byDisplayId: defineRoute(async request => {
    const displayId = parseInt(request.params["displayId"]);
    const problem = await fetchData("displayId", displayId);

    return (
      <ProblemJudgeSettingsPage
        key={uuid()}
        idType="displayId"
        problem={problem}
        ProblemTypeEditorComponent={await getProblemTypeEditorComponent(problem.meta.type as ProblemType)}
      />
    );
  })
};
