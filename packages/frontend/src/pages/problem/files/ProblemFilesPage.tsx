import AiProblemPanel from "@/pages/ai/AiProblemPanel";
import React, { useEffect, useState, useRef } from "react";
import {
  Dropdown,
  Grid,
  Icon,
  Header,
  Popup,
  Button,
  Form,
  Checkbox,
  List,
  Table,
  SemanticCOLORS,
  Progress,
  Ref,
  Modal,
  Message
} from "semantic-ui-react";
import { v4 as uuid } from "uuid";
import isEqual from "lodash/isEqual";
import pAll from "p-all";
import { useDebounce } from "use-debounce";

import style from "./ProblemFilesPage.module.less";

import api, { createPostApi } from "@/api";
import { aiText } from "@/pages/ai/api";
import { appState } from "@/appState";
import { announce } from "@/utils/announce";
import toast from "@/utils/toast";
import { useAsyncCallbackPending, useLocalizer, useScreenWidthWithin, Link } from "@/utils/hooks";
import getFileIcon from "@/utils/getFileIcon";
import formatFileSize from "@/utils/formatFileSize";
import downloadFile from "@/utils/downloadFile";
import openUploadDialog from "@/utils/openUploadDialog";
import { saveStream } from "@/utils/saveStream";
import { observer } from "mobx-react";
import { defineRoute, RouteError } from "@/AppRouter";
import { callApiWithFileUpload } from "@/utils/callApiWithFileUpload";
import { createZipStream } from "@/utils/zip";
import { JudgeDataReportView } from "@/components/JudgeDataReport";
import {
  ArchiveUploadSession,
  TestDataZipPlan,
  ProblemActionError,
  callProblemAction,
  uploadTestDataArchive,
  inspectTestDataZip,
  applyTestDataZip,
  discardTestDataZip
} from "./testDataArchive";
import { getProblemIdString, getProblemUrl } from "../utils";
import { onEnterPress } from "@/utils/onEnterPress";
import { isValidFilename } from "@/utils/validators";
import { Localizer, makeToBeLocalizedText } from "@/locales";
import { EmojiRenderer } from "@/components/EmojiRenderer";
import { actsAsButton, focusInPopup, keyboardMenu } from "@/utils/keyboard";

export async function downloadProblemFile(
  problemId: number,
  type: "TestData" | "AdditionalFile",
  filename: string,
  _: Localizer
) {
  if (!filename) return toast.error(_("problem_files.error.NO_SUCH_FILE"));

  const { requestError, response } = await api.problem.downloadProblemFiles({
    problemId,
    type,
    filenameList: [filename]
  });
  if (requestError) return toast.error(requestError(_));
  if (response.error) return toast.error(_(`problem_files.error.${response.error}`));
  if (response.downloadInfo.length === 0) return toast.error(_("problem_files.error.NO_SUCH_FILE"));

  downloadFile(response.downloadInfo[0].downloadUrl);
}

export async function downloadProblemFilesAsArchive(
  problemId: number,
  filename: string,
  type: "TestData" | "AdditionalFile",
  filenames: string[],
  _: Localizer
) {
  const { requestError, response } = await api.problem.downloadProblemFiles({
    problemId,
    type,
    filenameList: filenames
  });
  if (requestError) return toast.error(requestError(_));
  if (response.error) return toast.error(_(`problem_files.error.${response.error}`));

  const { downloadInfo } = response;

  if (downloadInfo.length === 0) return toast.error(_("problem_files.no_files_to_download"));

  let i = 0;
  const zipStream = createZipStream({
    async pull(ctrl) {
      if (i == downloadInfo.length) return ctrl.close();

      try {
        const response = await fetch(downloadInfo[i].downloadUrl);
        if (!response.ok) {
          throw response.statusText;
        }

        ctrl.enqueue({
          name: downloadInfo[i].filename,
          stream: () => response.body
        });
      } catch (e) {
        toast.error(
          _("problem_files.download_as_archive_error", {
            filename: downloadInfo[i].filename,
            error: e.toString()
          })
        );
        throw e;
      }

      i++;
    }
  });

  try {
    await saveStream(zipStream, filename);
  } catch (error) {
    toast.error(String(error));
  }
}

const MAX_UPLOAD_CONCURRENCY = 5;

async function fetchData(idType: "id" | "displayId", id: number) {
  const request = (testData: boolean) =>
    api.problem.getProblem({ [idType]: id, testData, additionalFiles: true, permissionOfCurrentUser: true });
  let { requestError, response } = await request(true);
  // Without access to the test data, the additional files can still be there to download
  if (response?.error === "PERMISSION_DENIED") ({ requestError, response } = await request(false));

  if (requestError) throw new RouteError(requestError, { showRefresh: true, showBack: true });
  else if (response.error) throw new RouteError(makeToBeLocalizedText(`problem_files.error.${response.error}`));

  return response;
}

interface FileUploadInfo {
  file: File;
  progressType: "Waiting" | "Uploading" | "Retrying" | "Requesting" | "Finalizing" | "Error" | "Cancelled";
  // Stops the transfer; only while bytes are being sent
  cancel?: () => void;
  // Uploads the same file again after a failure or a cancellation
  retry?: () => void;
  progress?: number;
  error?: string;
}

interface FileTableItem {
  uuid: string;
  filename: string;
  size: number;
  // The content's SHA-256, if recorded
  sha256?: string;
  upload?: FileUploadInfo;
}

interface FileTableRowProps {
  file: FileTableItem;
  hasPermission: boolean;
  selected: boolean;
  pending: boolean;
  onSelect: (checked: boolean) => void;
  onDownload: () => void;
  onRename: (newFilename: string) => Promise<boolean>;
  onDelete: () => Promise<void>;
}

let FileTableRow: React.FC<FileTableRowProps> = props => {
  const _ = useLocalizer("problem_files");

  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [errorOpen, setErrorOpen] = useState(false);

  const [newFilename, setNewFilename] = useState(props.file.filename);

  async function onRename() {
    if (await props.onRename(newFilename)) setRenameOpen(false);
  }

  async function onDelete() {
    await props.onDelete();
    setDeleteOpen(false);
  }

  function formatProgress(progress: number) {
    const str = progress.toFixed(1);
    if (str === "100.0") return "100";
    return str;
  }

  const [debouncedUploadProgress, debouncedUploadProgressControlFunctions] = useDebounce(
    (props.file.upload && props.file.upload.progress) || 0,
    24,
    {
      maxWait: 24
    }
  );
  if (props.file.upload && props.file.upload.progress === 100) debouncedUploadProgressControlFunctions.flush();

  function getUploadStatus() {
    const status = (() => {
      switch (props.file.upload.progressType) {
        case "Waiting":
          return (
            <>
              <Icon name="hourglass half" />
              {_(".progress_waiting")}
            </>
          );
        case "Uploading":
          return (
            <>
              <Icon name="cloud upload" />
              {_(".progress_uploading", {
                progress: formatProgress(debouncedUploadProgress)
              })}
            </>
          );
        case "Retrying":
          return (
            <>
              <Icon name="redo" />
              {_(".progress_retrying")}
            </>
          );
        case "Requesting":
          return (
            <>
              <Icon name="spinner" />
              {_(".progress_requesting")}
            </>
          );
        case "Finalizing":
          return (
            <>
              <Icon name="spinner" />
              {_(".progress_finalizing")}
            </>
          );
        case "Error":
          return (
            <>
              <Icon name="warning sign" />
              {_(".progress_error")}
            </>
          );
        case "Cancelled":
          return (
            <>
              <Icon name="warning circle" />
              {_(".progress_cancelled")}
            </>
          );
      }
    })();

    const { progressType, cancel, retry, error } = props.file.upload;
    return (
      <div className={style.uploadStatus}>
        <span>{status}</span>
        {progressType === "Error" && error && (
          // Pressed to read why: hovering isn't possible on a phone
          <Button
            type="button"
            basic
            compact
            size="mini"
            aria-expanded={errorOpen}
            onClick={() => setErrorOpen(!errorOpen)}
          >
            {errorOpen ? _(".hide_upload_error") : _(".show_upload_error")}
          </Button>
        )}
        {cancel && (
          // Only while the file's bytes are being sent
          <Button
            type="button"
            basic
            compact
            size="mini"
            aria-label={_(".cancel_upload_of", { filename: props.file.filename })}
            onClick={cancel}
          >
            {_(".cancel_upload")}
          </Button>
        )}
        {retry && (
          <Button
            type="button"
            basic
            compact
            size="mini"
            aria-label={_(".retry_upload_of", { filename: props.file.filename })}
            onClick={retry}
          >
            {_(".retry_upload")}
          </Button>
        )}
        {progressType === "Error" && errorOpen && (
          <div role="alert" className={style.uploadError}>
            {error}
          </div>
        )}
      </div>
    );
  }

  const isMobile = useScreenWidthWithin(0, 425 + 1);

  return (
    <>
      <Table.Row>
        <Table.Cell className={style.fileTableColumnFilename}>
          {props.file.upload && props.file.upload.progress != null && (
            <Progress percent={debouncedUploadProgress} indicating />
          )}
          <EmojiRenderer>
            <div className={style.filename}>
              <Checkbox
                className={style.fileTableCheckbox}
                checked={props.selected}
                disabled={!!props.file.upload}
                onChange={(e, { checked }) => props.onSelect(checked)}
              />
              <Icon name={getFileIcon(props.file.filename)} />
              {"\u200E" + props.file.filename}
            </div>
          </EmojiRenderer>
        </Table.Cell>
        {!isMobile && (
          <Table.Cell textAlign="center" title={props.file.sha256 ? `SHA-256 ${props.file.sha256}` : undefined}>
            {formatFileSize(props.file.size, 1)}
          </Table.Cell>
        )}
        <Table.Cell className={style.fileTableColumnOperations} textAlign="center">
          {props.file.upload ? (
            getUploadStatus()
          ) : (
            <>
              <Icon
                {...actsAsButton}
                aria-label={_("common.controls.download")}
                className={style.fileTableOperationIcon}
                name="download"
                onClick={() => props.onDownload()}
              />
              {props.hasPermission && (
                <>
                  <Popup
                    trigger={
                      <Icon
                        {...actsAsButton}
                        aria-label={_("common.controls.rename")}
                        disabled={props.pending}
                        className={style.fileTableOperationIcon}
                        name="pencil alternate"
                      />
                    }
                    disabled={props.pending}
                    open={renameOpen}
                    onOpen={() => setRenameOpen(true)}
                    onClose={() => !props.pending && setRenameOpen(false)}
                    content={
                      <Form>
                        <Form.Input
                          style={{ width: 230 }}
                          placeholder={_(".new_filename")}
                          value={newFilename}
                          onChange={(e, { value }) => setNewFilename(value)}
                          onKeyPress={onEnterPress(() => onRename())}
                        />
                        <Button primary loading={props.pending} onClick={onRename}>
                          {_(".rename")}
                        </Button>
                      </Form>
                    }
                    on="click"
                    position="top center"
                  />
                  <Popup
                    trigger={
                      <Icon
                        {...actsAsButton}
                        aria-label={_("common.controls.delete")}
                        disabled={props.pending}
                        className={style.fileTableOperationIcon}
                        name="delete"
                      />
                    }
                    disabled={props.pending}
                    open={deleteOpen}
                    onOpen={() => setDeleteOpen(true)}
                    onClose={() => !props.pending && setDeleteOpen(false)}
                    content={
                      <Button negative loading={props.pending} onClick={onDelete}>
                        {_(".confirm_delete")}
                      </Button>
                    }
                    on="click"
                    position="top center"
                  />
                </>
              )}
            </>
          )}
        </Table.Cell>
      </Table.Row>
    </>
  );
};

FileTableRow = observer(FileTableRow);

interface FileTableProps {
  hasPermission: boolean;
  color: SemanticCOLORS;
  files: FileTableItem[];
  onDownloadFile: (filename: string) => void;
  onDownloadFilesAsArchive: (filenames: string[]) => void;
  onRenameFile: (filename: string, newFilename: string) => Promise<boolean>;
  onDeleteFiles: (filenames: string[]) => Promise<void>;
  onUploadFiles: (files: File[]) => void;
  onUploadArchive?: () => void;
}

let FileTable: React.FC<FileTableProps> = props => {
  const _ = useLocalizer("problem_files");

  const [selectedFiles, setSelectedFiles] = useState(new Set<string>());

  const nonUploadingFiles = props.files.filter(file => !file.upload);
  useEffect(() => {
    const fileUuids = nonUploadingFiles.map(file => file.uuid);
    const newSelectedFiles = new Set<string>();
    for (const fileUuid of selectedFiles) {
      if (fileUuids.includes(fileUuid)) newSelectedFiles.add(fileUuid);
    }

    if (!isEqual(selectedFiles, newSelectedFiles)) setSelectedFiles(newSelectedFiles);
  }, [props.files]);

  function onSelectAll(checked: boolean) {
    setSelectedFiles(new Set(checked ? nonUploadingFiles.map(file => file.uuid) : []));
  }

  function onSelect(fileUuid: string, checked: boolean) {
    const newSelectedFiles = new Set(selectedFiles);
    if (checked) newSelectedFiles.add(fileUuid);
    else newSelectedFiles.delete(fileUuid);
    setSelectedFiles(newSelectedFiles);
  }

  const selectedFilesArray = props.files.filter(file => selectedFiles.has(file.uuid));

  const [pendingFiles, setPendingFiles] = useState(new Set<string>());
  function setPending(fileUuids: string | string[], pending: boolean) {
    const newPendingFiles = new Set(pendingFiles);

    if (typeof fileUuids === "string") fileUuids = [fileUuids];

    for (const fileUuid of fileUuids) {
      if (pending) newPendingFiles.add(fileUuid);
      else newPendingFiles.delete(fileUuid);
    }

    setPendingFiles(newPendingFiles);
  }

  async function onRename(fileUuid: string, filename: string, newFilename: string) {
    if (pendingFiles.has(fileUuid)) return false;
    setPending(fileUuid, true);
    try {
      return await props.onRenameFile(filename, newFilename);
    } finally {
      setPending(fileUuid, false);
    }
  }

  async function onDelete(fileUuids: string[], filenames: string[]) {
    if (fileUuids.some(fileUuid => pendingFiles.has(fileUuid))) return;
    setPending(fileUuids, true);
    await props.onDeleteFiles(filenames);
    setPending(fileUuids, false);
  }

  const uploadingCount = props.files.filter(
    file => file.upload && file.upload.progressType !== "Error" && file.upload.progressType !== "Cancelled"
  ).length;

  const [overridingFiles, setOverridingFiles] = useState<string[]>([]);
  const refDoUpload = useRef<() => void>();
  async function onUploadButtonClick() {
    if (uploadingCount) return;

    openUploadDialog(files => {
      if (files.some(file => !isValidFilename(file.name))) {
        // This shouldn't happen
        toast.error(_(".invalid_filename"));
        return;
      }

      const doUpload = () => props.onUploadFiles(files);

      // Cancelled and Error uploads will not be shown as overriding
      const currentFilenames = props.files.filter(file => !file.upload).map(file => file.filename);
      const overriding = files.map(file => file.name).filter(filename => currentFilenames.includes(filename));
      if (overriding.length > 0) {
        setOverridingFiles(overriding);
        refDoUpload.current = doUpload;
      } else doUpload();
    });
  }

  const [refSelectedInfoDropdown, setRefSelectedInfoDropdown] = useState<HTMLElement>(null);
  const [selectedInfoDropdownOpen, setSelectedInfoDropdownOpen] = useState(false);
  const [popupDeleteSelectedOpen, setPopupDeleteSelectedOpen] = useState(false);
  const [deleteSelectedPending, onDeleteSelected] = useAsyncCallbackPending(async () => {
    await props.onDeleteFiles(selectedFilesArray.map(file => file.filename));
    setPopupDeleteSelectedOpen(false);
  });

  const isMobile = useScreenWidthWithin(0, 425 + 1);

  return (
    <>
      <Table
        compact
        color={props.color}
        className={style.fileTable + (!props.hasPermission ? " " + style.noManagePermission : "")}
        unstackable
      >
        <Table.Header>
          <Table.Row>
            <Table.HeaderCell>
              <Checkbox
                className={style.fileTableCheckbox}
                checked={selectedFiles.size > 0}
                indeterminate={selectedFiles.size > 0 && selectedFiles.size < nonUploadingFiles.length}
                disabled={deleteSelectedPending}
                onChange={(e, { checked }) => onSelectAll(checked)}
              />
              {_(".filename")}
            </Table.HeaderCell>
            {!isMobile && (
              <Table.HeaderCell className={style.fileTableColumnSize} textAlign="center">
                {_(".size")}
              </Table.HeaderCell>
            )}
            <Table.HeaderCell textAlign="center" className={style.fileTableColumnOperations}>
              {props.hasPermission ? _(".operations_and_status") : _(".operations")}
            </Table.HeaderCell>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {props.files.length === 0 ? (
            <Table.Row>
              <Table.HeaderCell colSpan={isMobile ? 2 : 3} textAlign="center" className={style.filesTableNoFiles}>
                <Header>{_(".no_files")}</Header>
              </Table.HeaderCell>
            </Table.Row>
          ) : (
            props.files.map(file => (
              <FileTableRow
                key={file.uuid}
                file={file}
                hasPermission={props.hasPermission}
                selected={selectedFiles.has(file.uuid)}
                pending={pendingFiles.has(file.uuid)}
                onSelect={checked => onSelect(file.uuid, checked)}
                onDownload={() => props.onDownloadFile(file.filename)}
                onRename={newFilename => onRename(file.uuid, file.filename, newFilename)}
                onDelete={() => onDelete([file.uuid], [file.filename])}
              />
            ))
          )}
        </Table.Body>
        <Table.Footer fullWidth>
          <Table.Row>
            <Table.HeaderCell colSpan={isMobile ? 2 : 3}>
              <div className={style.fileTableFooterInfo}>
                <div className={style.tableFooterText}>
                  {selectedFilesArray.length > 0 ? (
                    <Ref innerRef={setRefSelectedInfoDropdown}>
                      <Dropdown
                        {...keyboardMenu}
                        open={selectedInfoDropdownOpen}
                        onOpen={() => !popupDeleteSelectedOpen && setSelectedInfoDropdownOpen(true)}
                        onClose={() => setSelectedInfoDropdownOpen(false)}
                        pointing
                        text={_(isMobile ? ".selected_files_count_and_size_narrow" : ".selected_files_count_and_size", {
                          count: selectedFilesArray.length.toString(),
                          totalSize: formatFileSize(
                            selectedFilesArray.reduce((sum, file) => sum + file.size, 0),
                            1
                          )
                        })}
                      >
                        <Dropdown.Menu className={style.fileTableSelectedFilesDropdownMenu}>
                          <Dropdown.Item
                            icon="download"
                            text={_(".download_as_archive")}
                            onClick={() =>
                              props.onDownloadFilesAsArchive(selectedFilesArray.map(file => file.filename))
                            }
                          />
                          {props.hasPermission && (
                            <Popup
                              trigger={<Dropdown.Item icon="delete" text={_(".delete")} />}
                              open={popupDeleteSelectedOpen}
                              onOpen={() => setPopupDeleteSelectedOpen(true)}
                              onClose={() => !deleteSelectedPending && setPopupDeleteSelectedOpen(false)}
                              context={refSelectedInfoDropdown}
                              content={
                                <Button negative loading={deleteSelectedPending} onClick={onDeleteSelected}>
                                  {_(".confirm_delete")}
                                </Button>
                              }
                              on="click"
                              position="top center"
                            />
                          )}
                        </Dropdown.Menu>
                      </Dropdown>
                    </Ref>
                  ) : uploadingCount ? (
                    _(
                      isMobile ? ".files_count_and_size_with_uploading_narrow" : ".files_count_and_size_with_uploading",
                      {
                        count: props.files.length.toString(),
                        totalSize: formatFileSize(
                          props.files.reduce((sum, file) => sum + file.size, 0),
                          1
                        ),
                        uploadingCount: uploadingCount.toString()
                      }
                    )
                  ) : (
                    _(isMobile ? ".files_count_and_size_narrow" : ".files_count_and_size", {
                      count: props.files.length.toString(),
                      totalSize: formatFileSize(
                        props.files.reduce((sum, file) => sum + file.size, 0),
                        1
                      )
                    })
                  )}
                </div>
                {props.hasPermission && props.onUploadArchive && (
                  <Button
                    className={style.tableFooterButton}
                    size="small"
                    type="button"
                    onClick={props.onUploadArchive}
                  >
                    {aiText("上传 ZIP", "Upload ZIP")}
                  </Button>
                )}
                {props.hasPermission && (
                  <Popup
                    trigger={
                      <Button
                        className={style.tableFooterButton}
                        icon="upload"
                        content={_(".upload")}
                        labelPosition="left"
                        primary
                        size={"small"}
                        loading={uploadingCount !== 0}
                        onClick={onUploadButtonClick}
                      />
                    }
                    open={overridingFiles.length !== 0}
                    onClose={() => setOverridingFiles([])}
                    content={
                      <>
                        <p>
                          <strong>{_(".confirm_override_question")}</strong>
                        </p>
                        <List>
                          {overridingFiles.map(filename => (
                            <EmojiRenderer key={filename}>
                              <List.Item icon={getFileIcon(filename)} content={filename} />
                            </EmojiRenderer>
                          ))}
                        </List>
                        <Ref innerRef={focusInPopup}>
                          <Button
                            onClick={() => {
                              setOverridingFiles([]);
                              refDoUpload.current();
                            }}
                          >
                            {_(".confirm_override")}
                          </Button>
                        </Ref>
                      </>
                    }
                    on="click"
                    position="left center"
                  />
                )}
              </div>
            </Table.HeaderCell>
          </Table.Row>
        </Table.Footer>
      </Table>
    </>
  );
};

FileTable = observer(FileTable);

interface ProblemFilesPageProps {
  idType?: "id" | "displayId";
  problem?: ApiTypes.GetProblemResponseDto;
}

let ProblemFilesPage: React.FC<ProblemFilesPageProps> = props => {
  const _ = useLocalizer("problem_files");

  const idString = getProblemIdString(props.problem.meta);

  useEffect(() => {
    appState.enterNewPage(`${_(".title")} ${idString}`, "problem_set");
  }, [appState.locale, props.problem]);

  function transformResponseToFileTableItems(fileList: ApiTypes.ProblemFileDto[]): FileTableItem[] {
    return fileList.map(file => ({
      uuid: uuid(),
      filename: file.filename,
      size: file.size,
      sha256: file.sha256
    }));
  }

  const [fileListTestData, setFileListTestData] = useState(
    transformResponseToFileTableItems(props.problem.testData ?? [])
  );
  const [fileListAdditionalFiles, setFileListAdditionalFiles] = useState(
    transformResponseToFileTableItems(props.problem.additionalFiles)
  );

  const [archive, setArchive] = useState<File>(null),
    [replaceExisting, setReplaceExisting] = useState(false),
    [archivePending, setArchivePending] = useState(false),
    [archiveProgress, setArchiveProgress] = useState(0),
    [archivePhase, setArchivePhase] = useState(""),
    [archiveError, setArchiveError] = useState(""),
    [archivePlan, setArchivePlan] = useState<TestDataZipPlan>(null),
    [archiveChoices, setArchiveChoices] = useState<Record<string, string>>({});
  // The upload session of the selected archive: a failed upload resumes, a sealed one is checked again without uploading.
  const archiveUpload = useRef<{ file: File; session?: ArchiveUploadSession; sealed?: string }>(null);
  const archiveAbort = useRef<AbortController>(null);

  function selectArchive() {
    openUploadDialog(files => {
      if (!files.length) return;
      if (files.length !== 1 || !/\.zip$/i.test(files[0].name)) {
        toast.error(aiText("请选择一个 ZIP 压缩包。", "Select one ZIP archive."));
        return;
      }
      if (files[0].size > 8 * 1024 ** 3) {
        toast.error(aiText("ZIP 压缩包不能超过 8 GiB。", "ZIP archives must not exceed 8 GiB."));
        return;
      }
      archiveUpload.current = { file: files[0] };
      setArchive(files[0]);
      setReplaceExisting(false);
      setArchivePlan(null);
      setArchiveError("");
    }, ".zip,application/zip");
  }

  function archiveErrorText(e: unknown) {
    if (!(e instanceof ProblemActionError))
      return aiText(
        "压缩包上传失败，请重试；已上传的部分会保留。",
        "Archive upload failed. Retry to continue where it stopped."
      );
    if (e.response?.requestError) return e.response.requestError(_);
    const code = e.code;
    const errors: Record<string, [string, string]> = {
      FILE_ALREADY_EXISTS: [
        "存在同名文件；如需替换，请勾选替换选项。",
        "Files already exist. Select the replacement option to overwrite them."
      ],
      ZIP_FILENAME_CONFLICT: [
        "压缩包内存在会重名的文件，请重命名后重试。",
        "Archive filenames conflict after extraction. Rename them and retry."
      ],
      AMBIGUOUS_ZIP_PAIR: [
        "测试点输入输出配对不唯一，请检查 .out 和 .ans 文件。",
        "Test case pairing is ambiguous. Check the .out and .ans files."
      ],
      ZIP_INTEGRITY_ERROR: ["压缩包已损坏或校验失败。", "The archive is corrupt or failed its integrity check."],
      ZIP_INSUFFICIENT_STORAGE: ["服务器可用存储空间不足。", "The server has insufficient storage space."],
      ZIP_TIMEOUT: ["解压超时，请分成较小的压缩包。", "Extraction timed out. Split the archive into smaller files."],
      UNSUPPORTED_ZIP: [
        "不支持此 ZIP 格式，请勿加密压缩包。",
        "This ZIP format is unsupported. Do not encrypt the archive."
      ],
      UNSAFE_ZIP_PATH: ["压缩包包含不安全的路径。", "The archive contains unsafe paths."],
      UNSAFE_ZIP_ENTRY: ["压缩包包含不支持的特殊文件。", "The archive contains unsupported special files."],
      DUPLICATE_ZIP_PATH: ["压缩包存在重复路径。", "The archive contains duplicate paths."],
      INVALID_ZIP_FILENAME: ["压缩包内的文件名无效。", "An archive filename is invalid."],
      INVALID_ZIP: ["无效的 ZIP 压缩包。", "Invalid ZIP archive."],
      PLAN_CONFLICT: [
        "检查之后题目的文件或评测设置已被修改，请重新检查。",
        "The problem's files or judge settings changed after the check. Check the archive again."
      ],
      PLAN_EXPIRED: ["检查结果已过期，请重新检查。", "The check has expired. Check the archive again."],
      PLAN_MISMATCH: [
        "检查结果与此次导入不符，请重新检查。",
        "The check doesn't match this import. Check the archive again."
      ],
      AMBIGUOUS_TESTCASES: [
        "请为每个有多个候选输出文件的输入文件选择输出文件。",
        "Choose an output file for every input file that has more than one candidate."
      ],
      EXPLICIT_TESTCASES_REQUIRED: [
        "自动配对仍有歧义：请先在评测设置中明确列出测试点，或改用不会混淆的文件名。",
        "Automatic pairing is still ambiguous: list the test cases explicitly in Judge settings first, or use filenames that can't be confused."
      ],
      TOO_MANY_AMBIGUOUS_TESTCASES: [
        "压缩包中有歧义的测试点太多，无法一次确认。请拆分压缩包或重命名文件。",
        "The archive has too many ambiguous test cases to confirm at once. Split it or rename the files."
      ],
      UPLOAD_SESSION_EXPIRED: ["上传已过期，请重新选择压缩包。", "The upload has expired. Select the archive again."]
    };
    const limits = [
      "ZIP_SIZE_LIMIT",
      "ZIP_DIRECTORY_LIMIT",
      "ZIP_FILE_SIZE_LIMIT",
      "ZIP_FILE_COUNT_LIMIT",
      "ZIP_TOTAL_SIZE_LIMIT",
      "ZIP_EXPANSION_LIMIT"
    ];
    return limits.includes(code)
      ? aiText(
          "压缩包超出大小或数量限制：最多 4096 个文件，单文件 256 MiB，压缩包及展开总量 8 GiB，且不能超过题目剩余配额。",
          "Archive limits exceeded: up to 4,096 files, 256 MiB per file, and 8 GiB compressed / extracted, within the problem's remaining quota."
        )
      : errors[code]
        ? aiText(...errors[code])
        : _(`.error.${code}`);
  }

  // Uploads the archive (or continues its upload) and asks the server what importing it would do. Nothing changes yet.
  async function checkArchive() {
    if (!archive || archivePending) return;
    const upload = archiveUpload.current?.file === archive ? archiveUpload.current : { file: archive };
    archiveUpload.current = upload;
    const controller = new AbortController();
    archiveAbort.current = controller;
    setArchivePending(true);
    setArchiveError("");
    try {
      if (!upload.sealed) {
        setArchivePhase("Uploading");
        upload.sealed = await uploadTestDataArchive({
          problemId: props.problem.meta.id,
          file: archive,
          previous: upload.session,
          signal: controller.signal,
          onSession: session => (upload.session = session),
          onProgress: progress => setArchiveProgress(Math.round(progress * 100))
        });
      }
      setArchivePhase("Processing");
      const plan = await inspectTestDataZip(props.problem.meta.id, upload.sealed, replaceExisting);
      setArchiveChoices({});
      setArchivePlan(plan);
    } catch (e) {
      if (e instanceof ProblemActionError && e.code === "UPLOAD_SESSION_EXPIRED")
        archiveUpload.current = { file: archive };
      if (e?.name !== "AbortError") setArchiveError(archiveErrorText(e));
    } finally {
      archiveAbort.current = null;
      setArchivePending(false);
      setArchiveProgress(0);
      setArchivePhase("");
    }
  }

  // Installs exactly the checked state.
  async function applyArchive() {
    if (!archivePlan || archivePending) return;
    setArchivePending(true);
    setArchiveError("");
    try {
      const response = await applyTestDataZip(
        props.problem.meta.id,
        archivePlan,
        Object.entries(archiveChoices).map(([input, output]) => ({ input, output }))
      );
      const imported = transformResponseToFileTableItems(response.importedFiles || []);
      setFileListTestData(current =>
        current.filter(file => !imported.some(next => next.filename === file.filename)).concat(imported)
      );
      toast.success(aiText(`已导入 ${imported.length} 个文件。`, `Imported ${imported.length} files.`));
      archiveUpload.current = null;
      setArchivePlan(null);
      setArchive(null);
    } catch (e) {
      if (e instanceof ProblemActionError && ["PLAN_CONFLICT", "PLAN_EXPIRED", "PLAN_MISMATCH"].includes(e.code))
        setArchivePlan(null);
      setArchiveError(archiveErrorText(e));
    } finally {
      setArchivePending(false);
    }
  }

  function backFromArchivePlan() {
    if (archivePlan) discardTestDataZip(props.problem.meta.id, archivePlan.id);
    setArchivePlan(null);
    setArchiveError("");
  }

  // Closing stops an upload in progress; a closed dialog leaves nothing behind on the server.
  function closeArchive() {
    if (archivePending) {
      archiveAbort.current?.abort();
      return;
    }
    const problemId = props.problem.meta.id,
      plan = archivePlan,
      upload = archiveUpload.current;
    // A sealed upload can only be cancelled once no plan uses it
    (async () => {
      if (plan) await discardTestDataZip(problemId, plan.id);
      if (upload?.session || upload?.sealed)
        await callProblemAction("archiveUpload/cancel", {
          problemId,
          uuid: upload.session?.uuid ?? upload.sealed
        }).catch(() => null);
    })();
    archiveUpload.current = null;
    setArchivePlan(null);
    setArchive(null);
    setArchiveError("");
  }

  async function onRenameFile(
    type: "TestData" | "AdditionalFile",
    setFileList: typeof setFileListTestData,
    filename: string,
    newFilename: string
  ) {
    if (!isValidFilename(newFilename)) {
      toast.error(_(".invalid_filename"));
      return false;
    }

    const { requestError, response } = await api.problem.renameProblemFile({
      problemId: props.problem.meta.id,
      type,
      filename,
      newFilename
    });
    if (requestError) {
      toast.error(requestError(_));
      return false;
    }

    if (response.error) {
      toast.error(_(`.error.${response.error}`));
      return false;
    }

    // Unpack state object later to prevent from using a dirty value
    setFileList(fileList =>
      fileList.map(file =>
        file.filename !== filename
          ? file
          : Object.assign({}, file, {
              filename: newFilename
            })
      )
    );
    return true;
  }

  async function onDeleteFiles(
    type: "TestData" | "AdditionalFile",
    setFileList: typeof setFileListTestData,
    filenames: string[]
  ) {
    const { requestError, response } = await api.problem.removeProblemFiles({
      problemId: props.problem.meta.id,
      type,
      filenames: filenames
    });
    if (requestError) {
      toast.error(requestError(_));
      return;
    }

    if (response.error) {
      toast.error(_(`.error.${response.error}`));
      return;
    }

    // Unpack state object later to prevent from using a dirty value
    setFileList(fileList => fileList.filter(file => !filenames.includes(file.filename)));
  }

  async function onUploadFiles(
    type: "TestData" | "AdditionalFile",
    fileList: typeof fileListTestData,
    setFileList: typeof setFileListTestData,
    files: File[]
  ) {
    const uploadingFilenames = files.map(file => file.name);
    const uploadingFileList: FileTableItem[] = [];
    for (const file of files) {
      uploadingFileList.push({
        uuid: uuid(),
        filename: file.name,
        size: file.size,
        upload: {
          file: file,
          progressType: "Waiting"
        }
      });
    }
    const newFileList = fileList.filter(file => !uploadingFilenames.includes(file.filename)).concat(uploadingFileList);
    setFileList(newFileList);

    function updateFileUploadInfo(fileUuid: string, uploadInfo: Partial<FileUploadInfo>) {
      setFileList(fileList => {
        const newFileList = Array.from(fileList);
        for (const i in newFileList) {
          if (newFileList[i].uuid === fileUuid) {
            newFileList[i] = Object.assign({}, fileList[i], {
              upload: uploadInfo ? Object.assign({}, fileList[i].upload, uploadInfo) : null
            });
            return newFileList;
          }
        }
        return fileList;
      });
    }

    async function uploadItem(item: FileTableItem) {
      const { uploadCancelled, uploadError, requestError, response } = await callApiWithFileUpload({
        api: api.problem.addProblemFile,
        request: {
          problemId: props.problem.meta.id,
          type,
          filename: item.filename
        },
        file: item.upload.file,
        onProgress: progress => {
          const finalizing = progress.status === "Finalizing";
          updateFileUploadInfo(item.uuid, {
            progressType: progress.status,
            progress: progress.progress * 100,
            // Once the server has the whole file there is nothing left to cancel
            ...(finalizing ? { cancel: null } : {})
          });
          if (finalizing) announce(_(".finalizing_announcement", { filename: item.filename }));
        },
        onCancelAvailable: cancelFunction =>
          updateFileUploadInfo(item.uuid, {
            cancel: cancelFunction
          })
      });

      const failed = (error: string) => {
        announce(_(".upload_failed_announcement", { filename: item.filename, error }), "assertive");
        updateFileUploadInfo(item.uuid, {
          progressType: "Error",
          error,
          cancel: null,
          retry: () => restartItem(item)
        });
      };
      if (uploadCancelled) {
        updateFileUploadInfo(item.uuid, {
          progressType: "Cancelled",
          cancel: null,
          retry: () => restartItem(item)
        });
      } else if (uploadError) {
        console.log("Error uploading file", uploadError);
        failed(String(uploadError));
      } else if (requestError) {
        failed(requestError(_));
      } else if (response.error) {
        failed(_(`.error.${response.error}`));
      } else updateFileUploadInfo(item.uuid, null);
    }

    function restartItem(item: FileTableItem) {
      updateFileUploadInfo(item.uuid, { progressType: "Waiting", progress: null, error: null, retry: null });
      uploadItem(item);
    }

    const uploadTasks: Array<() => Promise<void>> = uploadingFileList.map(item => () => uploadItem(item));

    await pAll(uploadTasks, {
      concurrency: MAX_UPLOAD_CONCURRENCY
    });
  }

  const isWideScreen = useScreenWidthWithin(960, Infinity);

  const fileTableTestdata = (
    <>
      <Header
        className={style.header + " withIcon"}
        icon="file alternate"
        as="h2"
        content={
          <>
            {_(".header_testdata")}
            <Button
              className={style.backToProblem}
              primary
              as={Link}
              href={getProblemUrl(props.problem.meta)}
              content={_(".back_to_problem")}
            />
          </>
        }
      />
      {props.problem.testData ? (
        <FileTable
          hasPermission={props.problem.permissionOfCurrentUser.includes("Modify")}
          color="green"
          files={fileListTestData}
          onDownloadFile={filename => downloadProblemFile(props.problem.meta.id, "TestData", filename, _)}
          onDownloadFilesAsArchive={filenames =>
            downloadProblemFilesAsArchive(props.problem.meta.id, `TestData_${idString}.zip`, "TestData", filenames, _)
          }
          onRenameFile={(filename, newFilename) => onRenameFile("TestData", setFileListTestData, filename, newFilename)}
          onDeleteFiles={filenames => onDeleteFiles("TestData", setFileListTestData, filenames)}
          onUploadFiles={files => onUploadFiles("TestData", fileListTestData, setFileListTestData, files)}
          onUploadArchive={selectArchive}
        />
      ) : (
        <Message info content={_(".test_data_hidden")} />
      )}
    </>
  );

  const fileTableAdditionalFile = (
    <>
      <Header
        className={style.header + " withIcon"}
        icon="file alternate outline"
        as="h2"
        content={_(".header_additional_files")}
      />
      <FileTable
        hasPermission={props.problem.permissionOfCurrentUser.includes("Modify")}
        color="pink"
        files={fileListAdditionalFiles}
        onDownloadFile={filename => downloadProblemFile(props.problem.meta.id, "AdditionalFile", filename, _)}
        onDownloadFilesAsArchive={filenames =>
          downloadProblemFilesAsArchive(
            props.problem.meta.id,
            `AdditionalFile_${idString}.zip`,
            "AdditionalFile",
            filenames,
            _
          )
        }
        onRenameFile={(filename, newFilename) =>
          onRenameFile("AdditionalFile", setFileListAdditionalFiles, filename, newFilename)
        }
        onDeleteFiles={filenames => onDeleteFiles("AdditionalFile", setFileListAdditionalFiles, filenames)}
        onUploadFiles={files =>
          onUploadFiles("AdditionalFile", fileListAdditionalFiles, setFileListAdditionalFiles, files)
        }
      />
    </>
  );

  return (
    <>
      <Modal
        open={!!archive}
        size={archivePlan ? "large" : "small"}
        closeOnDimmerClick={false}
        closeOnEscape={!archivePending}
        onClose={closeArchive}
      >
        <Modal.Header>{aiText("导入测试数据 ZIP", "Import test data ZIP")}</Modal.Header>
        <Modal.Content scrolling={!!archivePlan}>
          <p>{archive?.name}</p>
          {archivePlan ? (
            <>
              <p>
                {aiText(
                  "检查结果如下。导入只会写入这里列出的更改；如果题目在此期间被修改，需要重新检查。",
                  "This is what the import will do. It installs exactly these changes; if the problem changes in the meantime, check again."
                )}
              </p>
              <JudgeDataReportView
                report={archivePlan.report}
                choices={archiveChoices}
                onChoose={(input, output) => setArchiveChoices(current => ({ ...current, [input]: output }))}
              />
            </>
          ) : (
            <>
              <p>
                {aiText(
                  "上传打包好的 .in 和 .out / .ans 文件。系统会展开文件夹并自动配对测试点，先检查再导入：确认之前不会改动题目。同名文件默认不覆盖。导入后可在评测设置中配置子任务和分值。",
                  "Upload paired .in and .out / .ans files. Folders are unpacked and test cases paired automatically. The archive is checked first: nothing changes until you confirm the import. Existing files are kept by default. Configure subtasks and scores in Judge settings after import."
                )}
              </p>
              <Form.Checkbox
                label={aiText("替换已有同名文件", "Replace existing files with matching names")}
                checked={replaceExisting}
                disabled={archivePending}
                onChange={(_e, value) => setReplaceExisting(!!value.checked)}
              />
              {archivePending && (
                <Progress
                  active
                  percent={archivePhase === "Uploading" ? archiveProgress : 100}
                  progress={archivePhase === "Uploading"}
                  label={
                    archivePhase === "Uploading"
                      ? aiText("上传中", "Uploading")
                      : aiText("正在检查压缩包", "Checking the archive")
                  }
                />
              )}
            </>
          )}
          {archiveError && <Message negative>{archiveError}</Message>}
        </Modal.Content>
        <Modal.Actions>
          {archivePlan ? (
            <>
              <Button disabled={archivePending} onClick={backFromArchivePlan}>
                {aiText("返回", "Back")}
              </Button>
              <Button
                primary
                loading={archivePending}
                disabled={archivePending || archivePlan.report.ambiguous.some(set => !archiveChoices[set.input])}
                onClick={applyArchive}
              >
                {aiText("导入", "Import")}
              </Button>
            </>
          ) : (
            <>
              <Button disabled={archivePending && archivePhase !== "Uploading"} onClick={closeArchive}>
                {archivePending ? aiText("停止上传", "Stop upload") : aiText("取消", "Cancel")}
              </Button>
              <Button primary loading={archivePending} disabled={archivePending} onClick={checkArchive}>
                {archiveUpload.current?.sealed || archiveUpload.current?.session
                  ? aiText("继续并检查", "Continue and check")
                  : aiText("上传并检查", "Upload and check")}
              </Button>
            </>
          )}
        </Modal.Actions>
      </Modal>
      {props.problem.permissionOfCurrentUser.includes("Modify") && (
        <AiProblemPanel
          problemId={props.problem.meta.id}
          problemType={props.problem.meta.type}
          onCompleted={() => location.reload()}
        />
      )}
      <Grid>
        {isWideScreen ? (
          <>
            <Grid.Row>
              <Grid.Column width={8}>{fileTableTestdata}</Grid.Column>
              <Grid.Column width={8}>{fileTableAdditionalFile}</Grid.Column>
            </Grid.Row>
          </>
        ) : (
          <>
            <Grid.Row>
              <Grid.Column width={16}>{fileTableTestdata}</Grid.Column>
            </Grid.Row>
            <Grid.Row>
              <Grid.Column width={16}>{fileTableAdditionalFile}</Grid.Column>
            </Grid.Row>
          </>
        )}
      </Grid>
    </>
  );
};

ProblemFilesPage = observer(ProblemFilesPage);

export default {
  byId: defineRoute(async request => {
    const id = parseInt(request.params["id"]);
    const problem = await fetchData("id", id);

    return <ProblemFilesPage key={uuid()} idType="id" problem={problem} />;
  }),
  byDisplayId: defineRoute(async request => {
    const displayId = parseInt(request.params["displayId"]);
    const problem = await fetchData("displayId", displayId);

    return <ProblemFilesPage key={uuid()} idType="displayId" problem={problem} />;
  })
};
