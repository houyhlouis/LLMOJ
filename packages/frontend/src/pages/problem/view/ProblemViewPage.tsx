import { sourceLabel } from "../sourceLabel";
import { isVisibleProblemSection } from "../visibleSections";
import DifficultyRating from "@/components/DifficultyRating";
import React, { useEffect, useState, useRef } from "react";
import {
  Dropdown,
  Grid,
  Icon,
  Label,
  Header,
  Statistic,
  Menu,
  Divider,
  Popup,
  Button,
  Form,
  Message,
  Loader,
  List,
  Ref
} from "semantic-ui-react";
import { observer } from "mobx-react";
import update from "immutability-helper";
import objectPath from "object-path";
import { v4 as uuid } from "uuid";

import style from "./ProblemViewPage.module.less";

import api from "@/api";
import { Locale } from "@/interfaces/Locale";
import localeMeta from "@/locales/meta";
import { appState } from "@/appState";
import {
  useLocalizer,
  useLoginOrRegisterNavigation,
  useAsyncCallbackPending,
  CaptchaAction,
  useCaptcha,
  useScreenWidthWithin,
  useNavigationChecked,
  Link,
  useConfirmNavigation,
  useSubmissionReceipt,
  SubmissionReply
} from "@/utils/hooks";
import toast from "@/utils/toast";
import SampleView from "@/components/SampleView";
import SubmissionReceiptStatus from "@/components/SubmissionReceiptStatus";
import { isValidDisplayId } from "@/utils/validators";
import PermissionManager from "@/components/LazyPermissionManager";
import { sortTags } from "../problemTag";
import { defineRoute, RouteError } from "@/AppRouter";
import { StatusIcon } from "@/components/StatusText";
import { ProblemType } from "@/interfaces/ProblemType";
import { ProblemTypeView } from "./common/interface";
import MarkdownContent, { MarkdownContentPatcher } from "@/markdown/MarkdownContent";
import { callApiWithFileUpload } from "@/utils/callApiWithFileUpload";
import { getProblemDisplayName, getProblemIdString, getProblemUrl } from "../utils";
import { onEnterPress } from "@/utils/onEnterPress";
import { downloadProblemFile, downloadProblemFilesAsArchive } from "../files/ProblemFilesPage";
import { makeToBeLocalizedText } from "@/locales";
import { EmojiRenderer } from "@/components/EmojiRenderer";
import { actsAsButton, focusInPopup, keyboardMenu } from "@/utils/keyboard";
import { problemSetPreferences } from "../problem-set/problemSetPreferences";
import ProblemLifecycleDialog from "./ProblemLifecycleDialog";
import ProblemSolutions from "./ProblemSolutions";
import { saveBlob } from "@/utils/downloadFile";
import { exportProblemPackage } from "../package/problemPackage";
import { ProblemActionError } from "../files/testDataArchive";

export function useProblemViewMarkdownContentPatcher(problemId: number): MarkdownContentPatcher {
  const _ = useLocalizer();

  const FILE_DOWNLOAD_LINK_PREFIX = "file:";
  const FILE_DOWNLOAD_LINK_ALL_PREFIX = "allfiles:";

  const FILE_DOWNLOAD_LINK_PREFIXES = [FILE_DOWNLOAD_LINK_PREFIX, FILE_DOWNLOAD_LINK_ALL_PREFIX];

  function isStartedWithFileDownloadPrefix(url: string) {
    return FILE_DOWNLOAD_LINK_PREFIXES.some(s => url.startsWith(s));
  }

  function tryParseAndDownload(fileUrl: string) {
    if (fileUrl.startsWith(FILE_DOWNLOAD_LINK_ALL_PREFIX)) {
      downloadProblemFilesAsArchive(
        problemId,
        fileUrl.substr(FILE_DOWNLOAD_LINK_ALL_PREFIX.length),
        "AdditionalFile",
        [],
        _
      );
      return true;
    } else if (fileUrl.startsWith(FILE_DOWNLOAD_LINK_PREFIX)) {
      const filename = fileUrl.substr(FILE_DOWNLOAD_LINK_PREFIX.length).split("/").join("");

      downloadProblemFile(problemId, "AdditionalFile", filename, _);
      return true;
    }

    return false;
  }

  return {
    onPatchRenderer(renderer) {
      const originValidateLink = renderer.validateLink;
      renderer.validateLink = url => originValidateLink(url) || isStartedWithFileDownloadPrefix(url.toLowerCase());
    },
    onPatchResult(element) {
      const onLinkClick = (href: string) => (e: MouseEvent) => tryParseAndDownload(href) && e.preventDefault();

      for (const link of element.getElementsByTagName("a")) link.addEventListener("click", onLinkClick(link.href));
    },
    onXssFileterAttr(tagName, attrName, value, escapeAttrValue) {
      if (tagName === "a" && attrName === "href" && isStartedWithFileDownloadPrefix(value)) return true;
    }
  };
}

async function fetchData(idType: "id" | "displayId", id: number, locale: Locale) {
  const { requestError, response } = await api.problem.getProblem({
    [idType]: id,
    localizedContentsOfLocale: locale,
    tagsOfLocale: locale,
    samples: true,
    judgeInfo: true,
    judgeInfoToBePreprocessed: true,
    statistics: true,
    discussionCount: true,
    permissionOfCurrentUser: true,
    lastSubmissionAndLastAcceptedSubmission: true
  });

  if (requestError) throw new RouteError(requestError, { showRefresh: true, showBack: true });
  else if (response.error) throw new RouteError(makeToBeLocalizedText(`problem.error.${response.error}`));

  // Public grader headers have an independent capability; denying downloads must not hide the statement.
  const judgeInfo = response.judgeInfo as any;
  if (
    (response.meta.type === ProblemType.Communication || response.meta.type === ProblemType.Interaction) &&
    judgeInfo?.grader
  ) {
    const publicAliases = new Set(
      Object.keys(judgeInfo.extraSourceFiles?.cpp || {}).filter(
        name => name.length <= 256 && /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:h|hpp)$/.test(name) && !name.includes("..")
      )
    );
    if (publicAliases.size) {
      try {
        const attachments = await api.problem.getProblem({ id: response.meta.id, additionalFiles: true });
        if (!attachments.requestError && !attachments.response.error)
          response.additionalFiles = attachments.response.additionalFiles.filter(file =>
            publicAliases.has(file.filename)
          );
      } catch {
        // The statement remains usable when the optional attachment lookup is unavailable.
      }
    }
  }
  sortTags(response.tagsOfLocale);
  return response;
}

interface ProblemViewPageProps {
  idType: "id" | "displayId";
  requestedLocale: Locale;
  problem: ApiTypes.GetProblemResponseDto;
  ProblemTypeView: ProblemTypeView<any>;
  showSolutions?: boolean;
  solutionPage?: number;
}

let ProblemViewPage: React.FC<ProblemViewPageProps> = props => {
  const _ = useLocalizer("problem");
  const navigation = useNavigationChecked();

  const isMobile = useScreenWidthWithin(0, 768);

  const [idString, title, all] = getProblemDisplayName(
    props.problem.meta,
    props.problem.localizedContentsOfLocale.title,
    _,
    "tuple"
  );

  useEffect(() => {
    appState.enterNewPage(`${all} - ${_(".title")}`, "problem_set");
  }, [appState.locale, props.problem]);

  const captcha = useCaptcha(CaptchaAction.SubmitProblem);

  // Begin toggle tags
  const [showTags, setShowTags] = useState(problemSetPreferences.showTags);
  function toggleTags() {
    setShowTags(!showTags);
  }
  // End toggle tags

  // Begin set display ID
  const [setDisplayIdInputValue, setSetDisplayIdInputValue] = useState((props.problem.meta.displayId || "").toString());
  const [setDisplayIdPending, onSetDisplayId] = useAsyncCallbackPending(async () => {
    if (!isValidDisplayId(setDisplayIdInputValue)) {
      toast.error(_(".error.INVALID_DISPLAY_ID"));
    } else {
      const { requestError, response } = await api.problem.setProblemDisplayId({
        problemId: props.problem.meta.id,
        displayId: Number(setDisplayIdInputValue)
      });

      if (requestError) toast.error(requestError(_));
      else if (response.error) {
        toast.error(
          _(`.error.${response.error}`, {
            displayId: setDisplayIdInputValue
          })
        );
      } else {
        navigation.unconfirmed.navigate({
          pathname: !Number(setDisplayIdInputValue)
            ? getProblemUrl(props.problem.meta.id, { use: "id" })
            : getProblemUrl(Number(setDisplayIdInputValue), { use: "displayId" }),
          query: props.requestedLocale
            ? {
                locale: props.requestedLocale
              }
            : null
        });
      }
    }
  });
  // End set display ID

  // Begin set public
  const [setPublicPending, onSetPublic] = useAsyncCallbackPending(async (isPublic: boolean) => {
    const { requestError, response } = await api.problem.setProblemPublic({
      problemId: props.problem.meta.id,
      isPublic
    });

    if (requestError) toast.error(requestError(_));
    else if (response.error) {
      toast.error(_(`.error.${response.error}`));
    } else return navigation.unconfirmed.refresh();
  });
  // End set public

  // Begin "localized content unavailable" message
  const [localizedContentUnavailableMessageVisable, setLocalizedContentUnavailableMessageVisable] = useState(
    !appState.userPreference?.locale?.hideUnavailableMessage
  );
  // End "locaized content unavailable" message

  // Begin Permission Manager
  const refOpenPermissionManager = useRef<() => Promise<boolean>>();
  const [permissionManagerLoading, setPermissionManagerLoading] = useState(false);
  async function onGetInitialPermissions() {
    const { requestError, response } = await api.problem.getProblem({
      id: props.problem.meta.id,
      owner: true,
      permissions: true
    });
    if (requestError) toast.error(requestError(_));
    else if (response.error) toast.error(_(`.error.${response.error}`));
    else {
      return {
        owner: response.owner,
        userPermissions: response.permissions.userPermissions,
        groupPermissions: response.permissions.groupPermissions,
        haveSubmitPermission: props.problem.permissionOfCurrentUser.includes("ManagePermission")
      };
    }
    return null;
  }

  async function onSubmitPermissions(
    userPermissions: { userId: number; permissionLevel: number }[],
    groupPermissions: { groupId: number; permissionLevel: number }[]
  ) {
    const { requestError, response } = await api.problem.setProblemPermissions({
      problemId: props.problem.meta.id,
      userPermissions: userPermissions as any,
      groupPermissions: groupPermissions as any
    });
    if (requestError) toast.error(requestError(_));
    else if (response.error === "NO_SUCH_PROBLEM") toast.error(_(".error.NO_SUCH_PROBLEM"));
    else if (response.error) return response;
    return true;
  }

  async function onClickPermissionManage() {
    if (permissionManagerLoading) return;
    setPermissionManagerLoading(true);
    await refOpenPermissionManager.current();
    setPermissionManagerLoading(false);
  }

  const permissionManager = (
    <PermissionManager
      objectDescription={_(".action.permission_manager_description", { idString })}
      permissionsLevelDetails={{
        1: {
          title: _(".permission_level.read")
        },
        2: {
          title: _(".permission_level.write")
        }
      }}
      refOpen={refOpenPermissionManager}
      onGetInitialPermissions={onGetInitialPermissions}
      onSubmitPermissions={onSubmitPermissions}
    />
  );
  // End Permission Manager

  // Begin archive, restore and delete
  const [lifecycleOpen, setLifecycleOpen] = useState(false);
  const lifecycleDialog = props.problem.permissionOfCurrentUser.includes("Delete") && (
    <ProblemLifecycleDialog
      problemId={props.problem.meta.id}
      name={`${idString}. ${title}`}
      confirmation={getProblemIdString(props.problem.meta, { hideHashTagOnDisplayId: true })}
      open={lifecycleOpen}
      onClose={() => setLifecycleOpen(false)}
      onChanged={() => navigation.refresh()}
      onDeleted={() => navigation.unconfirmed.navigate("/p")}
    />
  );
  // End archive, restore and delete

  // Begin download statement
  const [exportPackagePending, onExportPackage] = useAsyncCallbackPending(async () => {
    try {
      const info = await exportProblemPackage(props.problem.meta.id);
      if (info.omissions.length)
        toast.info(
          appState.locale === "zh_CN"
            ? `题目包未包含 ${info.omissions.length} 项内容，清单在包内。`
            : `${info.omissions.length} items were left out of the package; the package lists them.`
        );
    } catch (e) {
      toast.error(
        e instanceof ProblemActionError ? (e.response?.requestError ? e.response.requestError(_) : e.code) : String(e)
      );
    }
  });
  const [downloadStatementPending, onDownloadStatement] = useAsyncCallbackPending(async () => {
    const { requestError, response } = await api.problem.downloadProblemStatement({
      problemId: props.problem.meta.id,
      locale: props.problem.localizedContentsOfLocale.locale as Locale
    });
    if (requestError) toast.error(requestError(_));
    else if (response.error) toast.error(_(`.error.${response.error}`));
    else saveBlob(new Blob([response.markdown], { type: "text/markdown;charset=utf-8" }), response.filename);
  });
  // End download statement

  const ProblemTypeView = props.ProblemTypeView;
  const submittable =
    props.problem.submittable &&
    !props.problem.meta.isArchived &&
    ProblemTypeView.isSubmittable(props.problem.judgeInfo);

  // Begin submit
  const [inSubmitView, setInSubmitView] = useState(false);
  const refScrollTopBackup = useRef(0);
  const [submissionContent, setSubmissionContent] = useState(
    props.problem.lastSubmission.lastSubmissionContent || ProblemTypeView.getDefaultSubmissionContent()
  );
  const scrollElement = document.documentElement;

  function openSubmitView() {
    refScrollTopBackup.current = scrollElement.scrollTop;
    scrollElement.scrollTop = 0;
    setInSubmitView(true);
  }

  function closeSubmitView() {
    // The statement is shown again at the place it was left, on every screen
    window.requestAnimationFrame(() => {
      scrollElement.scrollTop = refScrollTopBackup.current;
      // Back where the submit view was opened, for the keyboard
      document.querySelector<HTMLElement>("[data-problem-action=submit]")?.focus({ preventScroll: true });
    });
    setInSubmitView(false);
  }

  const [modified, setModified] = useConfirmNavigation();
  function updateSubmissionContent(path: string, value: any) {
    setModified(true);
    const spec = {};
    objectPath.set(spec, path + ".$set", value);
    setSubmissionContent(submissionContent => update(submissionContent, spec));
  }

  const [submitPending, setSubmitPending] = useState(false);

  // A submission whose reply got lost is looked up, instead of being sent a second time
  const receipt = useSubmissionReceipt({
    problemId: props.problem.meta.id,
    onReceived: () => setModified(false)
  });

  async function sendSubmission(send: () => Promise<SubmissionReply>) {
    if (submitPending) return;
    setSubmitPending(true);
    try {
      const reply = await send();
      // The receipt's status says what happened, or the person cancelled
      if (!reply || reply.uploadCancelled) return;
      const { uploadError, requestError, response } = reply;
      if (uploadError) toast.error(_(".upload_error", { error: uploadError.text }));
      else if (requestError) toast.error(requestError(_));
      else if (response.error) toast.error(_(`.error.${response.error}`));
      else {
        setModified(false);
        navigation.navigate(`/s/${response.submissionId}`);
      }
    } finally {
      setSubmitPending(false);
    }
  }

  const onSubmit = (onGetSubmitFile?: () => Promise<Blob>, asNew?: boolean) =>
    sendSubmission(async () => {
      const problemId = props.problem.meta.id;
      const file = onGetSubmitFile ? await onGetSubmitFile() : null;
      return await receipt.submit(
        // A file is packed anew each time, so it counts as other content
        file ?? JSON.stringify(submissionContent),
        (operation, final) =>
          callApiWithFileUpload({
            api: (request: ApiTypes.SubmitRequestDto) =>
              final(() => api.submission.submit(request, captcha)) as ReturnType<typeof api.submission.submit>,
            prepareUploadApi: (request, file, options) =>
              api.submission.prepareFileUpload(
                { problemId: request.problemId, content: request.content, fileSize: file.size },
                options
              ),
            request: { problemId, content: submissionContent, ...operation },
            file
          }),
        asNew
      );
    });

  const receiptStatus = (sendAsNew?: () => void) => (
    <SubmissionReceiptStatus
      receipt={receipt}
      submissionHref={id => `/s/${id}`}
      historyHref={`/s?problemId=${props.problem.meta.id}&submitter=${appState.currentUser?.username}`}
      onRepeat={() => sendSubmission(receipt.repeat)}
      onSendAsNew={sendAsNew}
    />
  );
  // End submit

  const navigateToLogin = useLoginOrRegisterNavigation("login");

  const statistic = (
    <Statistic.Group size="small" className={style.statistic}>
      <Statistic>
        <Statistic.Value>{props.problem.meta.acceptedSubmissionCount}</Statistic.Value>
        <Statistic.Label>{_(".statistic.accepted")}</Statistic.Label>
      </Statistic>
      <Statistic>
        <Statistic.Value>{props.problem.meta.submissionCount}</Statistic.Value>
        <Statistic.Label>{_(".statistic.submissions")}</Statistic.Label>
      </Statistic>
    </Statistic.Group>
  );

  const problemViewMarkdownContentPatcher = useProblemViewMarkdownContentPatcher(props.problem.meta.id);

  return (
    <>
      {permissionManager}
      {lifecycleDialog}
      <div className={style.topContainer}>
        <div className={style.titleSection}>
          <Header as="h1" className={style.header}>
            {props.problem.lastSubmission.lastAcceptedSubmission && (
              <Link
                className={style.lastAcceptedSubmission}
                href={`/s/${props.problem.lastSubmission.lastAcceptedSubmission.id}`}
              >
                <StatusIcon status="Accepted" />
              </Link>
            )}
            <EmojiRenderer>
              <span>
                {idString}.&nbsp;{title}
              </span>
            </EmojiRenderer>
            {props.problem.meta.locales.length > 1 && (
              <Dropdown
                {...keyboardMenu}
                icon="globe"
                className={style.languageSelectIcon}
                aria-label={_("common.footer.locale")}
              >
                <Dropdown.Menu>
                  {props.problem.meta.locales.map((locale: Locale) => (
                    <Dropdown.Item
                      key={locale}
                      onClick={() => {
                        navigation.navigate({
                          query: {
                            locale: locale
                          }
                        });
                      }}
                      flag={localeMeta[locale].flag}
                      text={_(`language.${locale}`)}
                      value={locale}
                      selected={locale === props.problem.localizedContentsOfLocale.locale}
                    />
                  ))}
                </Dropdown.Menu>
              </Dropdown>
            )}
          </Header>
          <div className={style.labels}>
            {props.problem.meta.isArchived && (
              <Label size={isMobile ? "small" : null} color="grey">
                <Icon name="archive" />
                {_(".meta_labels.archived")}
              </Label>
            )}
            {!props.problem.meta.isPublic && (
              <Label size={isMobile ? "small" : null} color="red" basic>
                <Icon name="eye slash" />
                {_(`.meta_labels.non_public`)}
              </Label>
            )}
            {!props.problem.meta.displayId && (
              <Label size={isMobile ? "small" : null} color="brown" basic>
                <Icon name="hashtag" />
                {_(`.meta_labels.no_display_id`)}
              </Label>
            )}
            <Label size={isMobile ? "small" : null} color="teal">
              <Icon name="book" />
              {_(`.type.${props.problem.meta.type}`)}
            </Label>
            {props.problem.meta.difficulty != null && (
              <Label>
                <DifficultyRating value={props.problem.meta.difficulty} />
              </Label>
            )}
            {props.problem.meta.originalProblem && (
              <Label>
                {appState.locale === "zh_CN" ? "原题：" : "Source: "}
                {/^https?:\/\//i.test(props.problem.meta.originalProblem) ? (
                  <a href={props.problem.meta.originalProblem} target="_blank" rel="noopener noreferrer">
                    {(props.problem.meta as ApiTypes.ProblemMetaDto & { originalProblemLabel?: string })
                      .originalProblemLabel ||
                      sourceLabel(props.problem.meta.originalProblem, props.problem.localizedContentsOfLocale.title)}
                  </a>
                ) : (
                  props.problem.meta.originalProblem
                )}
              </Label>
            )}
            <ProblemTypeView.Labels size={isMobile ? "small" : null} judgeInfo={props.problem.judgeInfo} />
            {props.problem.tagsOfLocale.length > 0 && (
              <>
                <Label
                  {...actsAsButton}
                  aria-expanded={showTags}
                  size={isMobile ? "small" : null}
                  color="grey"
                  as="a"
                  onClick={toggleTags}
                  className={style.toggleTagsLabel}
                >
                  {!showTags ? _(".show_tags") : _(".hide_tags")}
                  <Icon name={"caret down"} style={{ transform: showTags && "rotateZ(-90deg)" }} />
                </Label>
                {showTags && (
                  <>
                    {props.problem.tagsOfLocale.map(tag => (
                      <EmojiRenderer key={tag.id}>
                        <Label
                          size={isMobile ? "small" : null}
                          content={tag.name}
                          color={tag.color as any}
                          as={Link}
                          href={{
                            pathname: "/p",
                            query: {
                              tagIds: tag.id.toString()
                            }
                          }}
                        />
                      </EmojiRenderer>
                    ))}
                  </>
                )}
              </>
            )}
          </div>
        </div>
        {!isMobile && statistic}
      </div>
      <Divider className={style.divider} />
      <ProblemTypeView.SubmitView
        judgeInfo={props.problem.judgeInfo}
        lastSubmission={props.problem.lastSubmission}
        inSubmitView={inSubmitView}
        pendingSubmit={submitPending}
        submissionContent={submissionContent}
        onCloseSubmitView={closeSubmitView}
        onUpdateSubmissionContent={updateSubmissionContent}
        onSubmit={onSubmit}
        receiptStatus={receiptStatus}
      />
      <div className={style.statementView} style={{ display: inSubmitView ? "none" : null }}>
        <div className={style.leftContainer}>
          {!props.problem.meta.isPublic &&
            !props.problem.meta.isArchived &&
            !submittable &&
            props.problem.permissionOfCurrentUser.includes("Modify") && (
              <Message warning visible size="small" content={_(".draft_readiness")} />
            )}
          {props.problem.meta.isArchived && <Message icon="archive" size="small" content={_(".archived_notice")} />}
          {/* A submission from before a reload is looked up without opening the submit view */}
          {!inSubmitView && receiptStatus()}
          {props.showSolutions ? (
            <ProblemSolutions problemId={props.problem.meta.id} page={props.solutionPage} />
          ) : (
            <>
              {localizedContentUnavailableMessageVisable &&
                ![appState.contentLocale, props.requestedLocale].includes(
                  props.problem.localizedContentsOfLocale.locale as Locale
                ) && (
                  <Message
                    onDismiss={() => setLocalizedContentUnavailableMessageVisable(false)}
                    content={
                      <span
                        dangerouslySetInnerHTML={{
                          __html: _("common.localized_content_unavailable", {
                            display_locale: `<b>${_(`language.${props.problem.localizedContentsOfLocale.locale}`)}</b>`
                          })
                        }}
                      />
                    }
                  />
                )}
              {props.problem.localizedContentsOfLocale.contentSections
                .filter(section => isVisibleProblemSection(section, props.problem.samples))
                .map((section, i) => (
                  <React.Fragment key={i}>
                    <EmojiRenderer>
                      <Header size="large">{section.sectionTitle}</Header>
                    </EmojiRenderer>
                    {section.type === "Text" ? (
                      <>
                        <MarkdownContent content={section.text} patcher={problemViewMarkdownContentPatcher} />
                      </>
                    ) : (
                      <>
                        <SampleView
                          input={props.problem.samples[section.sampleId].inputData}
                          output={props.problem.samples[section.sampleId].outputData}
                        />
                        <Grid>
                          <Grid.Row className={style.sampleExplanation}>
                            <Grid.Column>
                              <MarkdownContent content={section.text} patcher={problemViewMarkdownContentPatcher} />
                            </Grid.Column>
                          </Grid.Row>
                        </Grid>
                      </>
                    )}
                  </React.Fragment>
                ))}
              {!!props.problem.additionalFiles?.length && (
                <>
                  <Header size="large">{_("problem_files.header_additional_files")}</Header>
                  <List>
                    {props.problem.additionalFiles.map(file => (
                      <List.Item key={file.uuid}>
                        <Button
                          basic
                          size="small"
                          onClick={() => downloadProblemFile(props.problem.meta.id, "AdditionalFile", file.filename, _)}
                        >
                          {file.filename}
                        </Button>
                      </List.Item>
                    ))}
                  </List>
                </>
              )}
            </>
          )}
        </div>
        {isMobile && (
          <>
            <Divider className={style.divider + " " + style.dividerBottom} />
            {statistic}
          </>
        )}
        <div className={style.rightContainer}>
          <div className={style.actionMenusWrapper}>
            <Menu pointing secondary vertical className={style.actionMenu}>
              {submittable && (
                <Popup
                  trigger={
                    <Menu.Item
                      {...actsAsButton}
                      data-problem-action="submit"
                      className={style.menuItemImportant}
                      name={_(".action.submit")}
                      icon="paper plane"
                      onClick={appState.currentUser ? openSubmitView : null}
                    />
                  }
                  disabled={!!appState.currentUser}
                  content={
                    <Ref innerRef={focusInPopup}>
                      <Button primary content={_(".action.login_to_submit")} onClick={() => navigateToLogin()} />
                    </Ref>
                  }
                  on="click"
                  position="top left"
                />
              )}
              <Menu.Item
                name={_(".action.submission")}
                icon="list"
                as={Link}
                href={{
                  pathname: "/s",
                  query:
                    props.idType === "id"
                      ? {
                          problemId: props.problem.meta.id.toString()
                        }
                      : {
                          problemDisplayId: props.problem.meta.displayId.toString()
                        }
                }}
              />
              {ProblemTypeView.enableStatistics() && (
                <Menu.Item
                  name={_(".action.statistics")}
                  icon="sort content ascending"
                  as={Link}
                  href={getProblemUrl(props.problem.meta, { subRoute: "statistics/fastest" })}
                />
              )}
              <Menu.Item
                as={Link}
                href={{
                  pathname: "/d",
                  query: {
                    problemId: props.problem.meta.id
                  }
                }}
              >
                <Icon name="comments" />
                {_(".action.discussion")}
                {props.problem.discussionCount ? (
                  <Label
                    className={style.discussionCount}
                    circular
                    content={props.problem.discussionCount}
                    size="tiny"
                  />
                ) : null}
              </Menu.Item>
              <Menu.Item
                as={Link}
                href={{ pathname: getProblemUrl(props.problem.meta), query: { tab: "solutions" } }}
                active={props.showSolutions}
              >
                <Icon name="book" />
                {_(".action.solutions")}
                {props.problem.solutionCount ? (
                  <Label className={style.discussionCount} circular content={props.problem.solutionCount} size="tiny" />
                ) : null}
              </Menu.Item>
              {props.showSolutions && (
                <Menu.Item
                  as={Link}
                  href={getProblemUrl(props.problem.meta)}
                  icon="file alternate outline"
                  name={appState.locale === "zh_CN" ? "题目" : "Problem"}
                />
              )}
              <Menu.Item
                name={_(".action.files")}
                icon="folder open"
                as={Link}
                href={getProblemUrl(props.problem.meta, { subRoute: "files" })}
              />
              {props.problem.permissionOfCurrentUser.includes("Modify") && (
                <Menu.Item {...actsAsButton} onClick={onExportPackage}>
                  <Icon name="archive" />
                  {appState.locale === "zh_CN" ? "导出题目包" : "Export package"}
                  <Loader size="tiny" active={exportPackagePending} />
                </Menu.Item>
              )}
              <Menu.Item {...actsAsButton} onClick={onDownloadStatement} title={_(".action.download_statement_title")}>
                <Icon name="download" />
                {_(".action.download_statement")}
                <Loader size="tiny" active={downloadStatementPending} />
              </Menu.Item>
            </Menu>
            <Menu pointing secondary vertical className={`${style.actionMenu} ${style.secondActionMenu}`}>
              {props.problem.meta.type === ProblemType.Traditional &&
                (props.problem.permissionOfCurrentUser.includes("Modify") ||
                  appState.currentUserHasPrivilege("ManageHack")) && (
                  <Menu.Item
                    as={Link}
                    href={`/p/id/${props.problem.meta.id}/hack-reference`}
                    icon="code"
                    name={appState.locale === "zh_CN" ? "标准代码 / STD" : "Reference code / STD"}
                  />
                )}
              {props.problem.permissionOfCurrentUser.includes("Modify") && (
                <Menu.Item
                  name={_(".action.edit")}
                  icon="edit"
                  as={Link}
                  href={{
                    pathname: getProblemUrl(props.problem.meta, { subRoute: "edit" }),
                    query: props.requestedLocale
                      ? {
                          locale: props.requestedLocale
                        }
                      : null
                  }}
                />
              )}
              {props.problem.permissionOfCurrentUser.includes("Modify") && (
                <Menu.Item
                  name={_(".action.judge_settings")}
                  icon="cog"
                  as={Link}
                  href={getProblemUrl(props.problem.meta, { subRoute: "judge-settings" })}
                />
              )}
              {props.problem.permissionOfCurrentUser.includes("ManagePermission") && (
                <Menu.Item {...actsAsButton} onClick={onClickPermissionManage}>
                  <Icon name="key" />
                  {_(".action.permission_manage")}
                  <Loader size="tiny" active={permissionManagerLoading} />
                </Menu.Item>
              )}
              {props.problem.permissionOfCurrentUser.includes("ManagePublicness") && (
                <Popup
                  trigger={<Menu.Item {...actsAsButton} name={_(".action.set_display_id")} icon="hashtag" />}
                  content={
                    <Form>
                      <Ref innerRef={focusInPopup}>
                        <Form.Input
                          style={{ width: 230 }}
                          placeholder={_(".action.set_display_id_new")}
                          aria-label={_(".action.set_display_id_new")}
                          value={setDisplayIdInputValue}
                          autoComplete="username"
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                            setSetDisplayIdInputValue(e.target.value)
                          }
                          onKeyPress={onEnterPress(() => onSetDisplayId())}
                        />
                      </Ref>
                      <Button loading={setDisplayIdPending} onClick={onSetDisplayId}>
                        {_(".action.set_display_id_submit")}
                      </Button>
                    </Form>
                  }
                  on="click"
                  position="top left"
                />
              )}
              {props.problem.permissionOfCurrentUser.includes("ManagePublicness") && (
                <Popup
                  trigger={
                    <Menu.Item
                      {...actsAsButton}
                      name={props.problem.meta.isPublic ? _(".action.set_non_public") : _(".action.set_public")}
                      icon={props.problem.meta.isPublic ? "eye slash" : "eye"}
                    />
                  }
                  content={
                    <Ref innerRef={focusInPopup}>
                      <Button
                        loading={setPublicPending}
                        color={props.problem.meta.isPublic ? null : "green"}
                        content={
                          props.problem.meta.isPublic
                            ? _(".action.set_non_public_confirm")
                            : _(".action.set_public_confirm")
                        }
                        onClick={() => onSetPublic(!props.problem.meta.isPublic)}
                      />
                    </Ref>
                  }
                  on="click"
                  position="top left"
                />
              )}
              {props.problem.permissionOfCurrentUser.includes("Delete") && (
                <Menu.Item
                  {...actsAsButton}
                  className={style.menuItemDangerous}
                  name={props.problem.meta.isArchived ? _(".action.restore_or_delete") : _(".action.archive_or_delete")}
                  icon="archive"
                  onClick={() => setLifecycleOpen(true)}
                />
              )}
            </Menu>
          </div>
        </div>
      </div>
    </>
  );
};

ProblemViewPage = observer(ProblemViewPage);

async function getProblemTypeView(type: ProblemType): Promise<ProblemTypeView<any>> {
  return (
    await (() => {
      switch (type) {
        case ProblemType.Traditional:
          return import("./types/TraditionalProblemView");
        case ProblemType.Interaction:
          return import("./types/InteractionProblemView");
        case ProblemType.Communication:
          return import("./types/CommunicationProblemView");
        case ProblemType.SubmitAnswer:
          return import("./types/SubmitAnswerProblemView");
      }
    })()
  ).default;
}

export default {
  byId: defineRoute(async request => {
    const id = parseInt(request.params["id"]);
    const requestedLocale: Locale = request.query["locale"] in Locale && (request.query["locale"] as Locale);
    const problem = await fetchData("id", id, requestedLocale || appState.contentLocale);

    return (
      <ProblemViewPage
        key={uuid()}
        idType="id"
        requestedLocale={requestedLocale}
        showSolutions={request.query.tab === "solutions"}
        solutionPage={Math.max(1, Math.min(10000, parseInt(request.query.solutionPage) || 1))}
        problem={problem}
        ProblemTypeView={await getProblemTypeView(problem.meta.type as ProblemType)}
      />
    );
  }),
  byDisplayId: defineRoute(async request => {
    const displayId = parseInt(request.params["displayId"]);
    const requestedLocale: Locale = request.query["locale"] in Locale && (request.query["locale"] as Locale);
    const problem = await fetchData("displayId", displayId, requestedLocale || appState.contentLocale);

    return (
      <ProblemViewPage
        key={uuid()}
        idType="displayId"
        requestedLocale={requestedLocale}
        showSolutions={request.query.tab === "solutions"}
        solutionPage={Math.max(1, Math.min(10000, parseInt(request.query.solutionPage) || 1))}
        problem={problem}
        ProblemTypeView={await getProblemTypeView(problem.meta.type as ProblemType)}
      />
    );
  })
};
