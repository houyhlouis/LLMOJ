import AiProblemPanel from "@/pages/ai/AiProblemPanel";
import { aiCall, AiJobDetail, AiJobSummary, AiTranslationReview } from "@/pages/ai/api";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Button, Dropdown, Form, Grid, Header, Icon, Menu, Message, Popup, Segment } from "semantic-ui-react";
import { v4 as uuid } from "uuid";

import style from "./ProblemEditPage.module.less";

import api from "@/api";
import { Locale } from "@/interfaces/Locale";
import localeMeta from "@/locales/meta";
import { appState } from "@/appState";
import toast from "@/utils/toast";
import { announce } from "@/utils/announce";
import { isForgotten, newOperationId, tellsItsAge } from "@/utils/operationKey";
import { describeFailure } from "@/utils/transport";
import {
  useLocalizer,
  useConfirmNavigation,
  useAsyncCallbackPending,
  useDialog,
  useNavigationChecked
} from "@/utils/hooks";
import { observer } from "mobx-react";
import { defineRoute, RouteError } from "@/AppRouter";
import { ProblemType } from "@/interfaces/ProblemType";
import { getProblemIdString, getProblemUrl } from "../utils";
import { makeToBeLocalizedText } from "@/locales";
import { LocalizeTab } from "@/components/LocalizeTab";
import { DRAFT_RETENTION_DAYS, DraftSaveResult } from "@/utils/contestDrafts";
import formatDateTime from "@/utils/formatDateTime";
import ContentEditor from "./ContentEditor";
import SampleEditor from "./SampleEditor";
import StatementReviewDialog from "./StatementReviewDialog";
import SuggestionReviewDialog from "./SuggestionReviewDialog";
import {
  addSample,
  contentOf,
  editStatement,
  markSaved,
  newStatement,
  openLocale,
  problemOf,
  removedLocales,
  sampleReferences,
  savedForm,
  SavedStatement,
  Statement
} from "./statement";
import { compareStatements, Difference, mergeStatements, sameStatement } from "./statementReview";
import {
  CreationAttempt,
  createStatementDraftWriter,
  loadStatementDraft,
  statementDraftOwner
} from "./statementDrafts";
import { applySuggestions, Suggestion, suggestionsFor } from "./suggestions";

type Problem = ApiTypes.GetProblemResponseDto;

const allLocales = Object.keys(localeMeta) as Locale[];

const requestProblem = (id: { id: number } | { displayId: number }) =>
  api.problem.getProblem({
    ...id,
    localizedContentsOfAllLocales: true,
    tagsOfLocale: appState.locale,
    samples: true,
    permissionOfCurrentUser: true
  });

async function fetchData(id: { id: number } | { displayId: number }): Promise<Problem> {
  const { requestError, response } = await requestProblem(id);

  if (requestError) throw new RouteError(requestError, { showRefresh: true, showBack: true });
  else if (response.error) throw new RouteError(makeToBeLocalizedText(`problem_edit.error.${response.error}`));

  return response;
}

async function fetchDataAllProblemTags(): Promise<ApiTypes.LocalizedProblemTagDto[]> {
  const { requestError, response } = await api.problem.getAllProblemTags({
    locale: appState.locale
  });

  if (requestError) throw new RouteError(requestError, { showRefresh: true, showBack: true });

  return response.tags;
}

/** What a translation task proposes for text that was there before. Null: nothing. */
async function requestTranslationReview(jobId: string): Promise<AiTranslationReview | null> {
  const { translationReview } = await aiCall<AiJobDetail>("jobDetail", { id: jobId });
  return translationReview?.changes.length ? translationReview : null;
}

const statementOf = (problem: Problem): SavedStatement => ({
  revision: problem.statementRevision,
  localizedContents: problem.localizedContentsOfAllLocales,
  samples: problem.samples,
  problemTagIds: problem.tagsOfLocale.map(problemTag => problemTag.id),
  difficulty: problem.meta.difficulty ?? null,
  originalProblem: problem.meta.originalProblem ?? ""
});

interface Editing {
  /** The version that is being edited. The next save names it, and a review tells from it who changed what. */
  base: SavedStatement;
  statement: Statement;
  /** A version saved by someone else since */
  theirs: SavedStatement | null;
  /** The draft it goes on with */
  restored?: ReturnType<typeof loadStatementDraft>;
}

/** Starts with the problem as it is, or goes on where this browser's draft stopped */
function startEditing(opened: SavedStatement | null, draft: Editing["restored"]): Editing {
  const statement = opened ? editStatement(opened) : newStatement(appState.locale);
  const fresh = { base: opened ?? savedForm(statement), statement, theirs: null };
  // An attempt that may have created the problem isn't settled by emptying the form
  if (!draft || (!draft.attempt && sameStatement(savedForm(draft.statement), fresh.base))) return fresh;
  const outdated = opened && !sameStatement(draft.base, opened);
  return {
    base: outdated ? draft.base : fresh.base,
    statement: draft.statement,
    theirs: outdated ? opened : null,
    restored: draft
  };
}

interface ProblemEditPageProps {
  idType?: "id" | "displayId";
  problem?: Problem;
  new?: boolean;
  allProblemTags: ApiTypes.LocalizedProblemTagDto[];
  requestedLocale?: Locale;
  /** The translation task whose suggestions the page was opened for */
  suggestionsOf?: string;
}

let ProblemEditPage: React.FC<ProblemEditPageProps> = props => {
  const _ = useLocalizer("problem_edit");
  const navigation = useNavigationChecked();

  const idString = !props.new && getProblemIdString(props.problem.meta);

  useEffect(() => {
    appState.enterNewPage(props.new ? `${_(".title_new")}` : `${_(".title_edit")} ${idString}`, "problem_set");
  }, [appState.locale, props.new, props.problem]);

  const problemId = props.problem?.meta.id;
  const [opened] = useState(() => (props.new ? null : statementOf(props.problem)));
  const [draftOwner] = useState(() => statementDraftOwner(problemId));
  const [start] = useState(() => startEditing(opened, loadStatementDraft(draftOwner)));

  const [base, setBase] = useState(start.base);
  const [theirs, setTheirs] = useState(start.theirs);
  const [newProblemType, setNewProblemType] = useState(
    (start.restored?.type as ProblemType) ?? ProblemType.Traditional
  );
  const [activeLocale, setActiveLocale] = useState(() => {
    const locales = start.statement.contents.map(content => content.locale);
    const wanted = [start.restored?.activeLocale, props.requestedLocale, appState.locale];
    return wanted.find(locale => locales.includes(locale)) ?? locales[0];
  });
  const [statement, setStatement] = useState(() => openLocale(start.statement, activeLocale));
  const form = useMemo(() => savedForm(statement), [statement]);
  const references = useMemo(() => sampleReferences(statement), [statement]);

  // What isn't saved yet
  const modified = useMemo(() => !sameStatement(form, base), [form, base]);
  // A page shown anew, e.g. in the site's other language, goes on with the draft
  const [, setConfirmNavigation] = useConfirmNavigation(true);
  useEffect(() => setConfirmNavigation(modified), [modified]);

  // For callbacks that finish later
  const now = useRef({ statement, base, modified });
  now.current = { statement, base, modified };

  // The draft in this browser
  const [draftStatus, setDraftStatus] = useState<{ savedAt: number; restored?: boolean } | "not-kept" | "ended" | null>(
    start.restored ? { savedAt: start.restored.savedAt, restored: true } : null
  );
  const draftWriter = useRef<ReturnType<typeof createStatementDraftWriter>>(null);
  useEffect(() => {
    const writer = createStatementDraftWriter(draftOwner, (result: DraftSaveResult) =>
      setDraftStatus(result === "saved" ? { savedAt: Date.now() } : result === "removed" ? null : result)
    );
    draftWriter.current = writer;
    return () => writer.close();
  }, []);
  /** Kept with the draft, so that a reload doesn't turn a repeated attempt into a second problem */
  const [attempt, setAttempt] = useState<CreationAttempt>(start.restored?.attempt ?? null);
  const kept = useRef(false);
  const draft = { base, statement, activeLocale, ...(props.new ? { type: newProblemType, attempt } : {}) };
  useEffect(() => {
    // Opening the page or a language isn't a change
    const restored = !kept.current && start.restored;
    kept.current = true;
    if (!modified && !attempt) discardDraft();
    else if (!restored) draftWriter.current.keep(draft);
  }, [form, base, activeLocale, newProblemType, attempt]);

  function discardDraft() {
    draftWriter.current.discard();
    setDraftStatus(status => (status === "ended" ? status : null));
  }

  function startAnew() {
    const { base, statement } = startEditing(opened, null);
    setBase(base);
    setTheirs(null);
    setTakenOver(null);
    setAttempt(null);
    setStatement(openLocale(statement, activeLocale));
  }

  async function create(form: SavedStatement) {
    // Nobody knows how old an attempt from an earlier version of this page is, and whether the server still knows it
    if (attempt && !tellsItsAge(attempt.operationId)) {
      setAttempt(null);
      return void toast.error(describeFailure({ lost: "outdated", unconfirmed: false }));
    }
    // The problem may exist already if an answer got lost. The same request once more finds it, or creates it now.
    const unanswered = !!attempt;
    const request = attempt ?? { operationId: newOperationId(), type: newProblemType, statement: form };
    setAttempt(request);
    draftWriter.current.keep({ ...draft, attempt: request });
    const { requestError, requestErrorStatus, response } = await api.problem.createProblem({
      ...request,
      type: request.type as ProblemType,
      expectedOwnerId: appState.currentUser?.id
    });
    if (requestError || response.error) {
      // A refusal, unlike a missing answer, says that this request created nothing. Whether an earlier one did, the
      // server only knows once it has looked for that problem: other refusals, e.g. for lack of a right, may come before.
      const isRefused = !!response || (requestErrorStatus >= 400 && requestErrorStatus < 500);
      const hasLooked = response?.error === "NO_SUCH_PROBLEM_TAG";
      // An attempt from weeks ago isn't sent again, as nobody can tell any more what came of it. The next one is new.
      if (hasLooked || (isRefused && !unanswered) || isForgotten(request.operationId)) setAttempt(null);
      return void toast.error(requestError ? requestError(_) : _(`.error.${response.error}`));
    }
    if (response.operationId !== request.operationId) return void toast.error(_(".unconfirmed.incomplete"));
    // What was entered after the request was made goes on as a draft of the new problem
    if (!sameStatement(savedForm(now.current.statement), request.statement)) {
      const writer = createStatementDraftWriter(statementDraftOwner(response.id), () => {});
      writer.keep({
        base: request.statement,
        statement: markSaved(now.current.statement, request.statement),
        activeLocale
      });
      writer.close();
      if (attempt) toast.info(_(".unconfirmed.found"));
    }
    draftWriter.current.discard();
    setConfirmNavigation(false);
    return void navigation.navigate(getProblemUrl(response.id, { subRoute: "edit" }));
  }

  /** Someone saved another version meanwhile */
  async function saveOnto(current: SavedStatement, sent: Statement, form: SavedStatement, from: SavedStatement) {
    // Changed and changed back, or to the same as mine: there is nothing to ask
    if (current.revision !== from.revision && !compareStatements(from, sent, current).length)
      return save(sent, form, current);
    setTheirs(current);
    setReviewing(true);
    return undefined;
  }

  async function save(sent: Statement, form: SavedStatement, from: SavedStatement): Promise<void> {
    const { requestError, response } = await api.problem.updateStatement({
      ...form,
      problemId,
      revision: from.revision,
      removedLocales: removedLocales(sent)
    });
    if (requestError) return void toast.error(requestError(_));
    const { error, current } = response;
    // If the reply to an earlier attempt was lost, the version on the server may be this one
    if (error === "STATEMENT_CHANGED" && current && !sameStatement(form, current))
      return saveOnto(current, sent, form, from);
    if (error && !current) return void toast.error(_(`.error.${error}`));
    setBase({ ...form, revision: response.revision ?? current?.revision });
    setTheirs(null);
    setTakenOver(null);
    setStatement(statement => markSaved(statement, form, sent));
    toast.success(_(".submit_success"));
    return undefined;
  }

  const [titledLocale, setTitledLocale] = useState<Locale>(null);
  const [pendingSubmit, onSubmit] = useAsyncCallbackPending(async (sent: Statement) => {
    const form = savedForm(sent);
    const problem = problemOf(form);
    if (problem?.kind === "untitled-default") {
      setTitledLocale(problem.titled);
      untitledDefaultDialog.open();
    } else if (problem) toast.error(_(`.error.${problem.kind}`));
    else if (props.new) await create(form);
    // The draft of a problem that was created without this page knowing: the server can't tell a conflict from it
    else if (!base.revision) await saveOnto(theirs, sent, form, base);
    else await save(sent, form, base);
  });

  const language = (locale: Locale) => locale && _(`language.${locale}`);
  const untitledDefaultDialog = useDialog(
    { size: "tiny", onClose: () => untitledDefaultDialog.close() },
    () => <Header content={_(".untitled_default.header")} />,
    () =>
      _(".untitled_default.content", {
        language: language(form.localizedContents[0]?.locale as Locale),
        titled: language(titledLocale)
      }),
    () => (
      <>
        <Button content={_(".untitled_default.stay")} onClick={() => untitledDefaultDialog.close()} />
        <Button
          primary
          content={_(".untitled_default.use_titled", { titled: language(titledLocale) })}
          onClick={() => {
            untitledDefaultDialog.close();
            const sent = { ...statement, defaultLocale: titledLocale };
            setStatement(sent);
            void onSubmit(sent);
          }}
        />
      </>
    )
  );

  // An AI task has ended, and may have changed the statement or propose other wording for it
  async function onAiCompleted({ id, action }: AiJobSummary) {
    const review = action === "translate" ? await requestTranslationReview(id).catch(() => null) : null;
    if (!now.current.modified) {
      // The page is shown anew, with the version of the statement that the suggestions belong to
      if (review) navigation.navigate({ pathname: window.location.pathname, query: { suggestions: id } });
      else navigation.refresh();
      return;
    }
    const { response } = await requestProblem({ id: problemId });
    if (!response || response.error) return;
    const current = statementOf(response);
    if (sameStatement(current, now.current.base)) setBase(current);
    else setTheirs(current);
    if (review) setTranslation({ review });
  }

  const [reviewing, setReviewing] = useState(false);
  /** Where the changes came from that are in the editor now and that the person hasn't saved yet */
  const [takenOver, setTakenOver] = useState<"review" | "suggestions">(null);
  useEffect(() => {
    if (theirs) announce(_(".review.changed"));
  }, [theirs]);
  function onApplyReview(differences: Difference[], taken: ReadonlySet<string>) {
    const merged = openLocale(mergeStatements(base, statement, theirs, differences, taken), activeLocale);
    setStatement(merged);
    setBase(theirs);
    setTheirs(null);
    setReviewing(false);
    const same = sameStatement(savedForm(merged), theirs);
    setTakenOver(same ? null : "review");
    // Not a toast: on a phone that would cover the button it is about
    if (same) toast.info(_(".review.same"));
    else announce(_(".review.applied"));
  }

  // What a translation task proposes, once it's known
  const [translation, setTranslation] = useState<{ loading?: true; failed?: string; review?: AiTranslationReview }>(
    props.suggestionsOf ? { loading: true } : null
  );
  const [choosing, setChoosing] = useState(false);
  async function loadSuggestions() {
    setTranslation({ loading: true });
    try {
      const review = await requestTranslationReview(props.suggestionsOf);
      setTranslation({ review });
      setChoosing(!!review && base.revision === review.revision);
    } catch (error) {
      setTranslation({ failed: error.message });
    }
  }
  useEffect(() => {
    if (props.suggestionsOf) void loadSuggestions();
  }, []);
  const suggestions = useMemo(
    () => (translation?.review ? suggestionsFor(statement, base, translation.review) : []),
    [translation, statement, base]
  );
  const suggestedLanguage = translation?.review && _(`language.${translation.review.locale}`);
  function onApplySuggestions(chosen: Suggestion[]) {
    const locale = translation.review.locale as Locale;
    setStatement(applySuggestions(statement, locale, chosen));
    setActiveLocale(locale);
    setTranslation(null);
    setChoosing(false);
    setTakenOver("suggestions");
    announce(_(".suggestions.applied"));
  }

  function onBackToProblem() {
    draftWriter.current.discard();
    setConfirmNavigation(false);

    if (props.new) {
      navigation.navigate("/p");
    } else {
      navigation.navigate({
        pathname: getProblemUrl(props.problem.meta, { use: props.idType }),
        query: props.requestedLocale
          ? {
              locale: props.requestedLocale
            }
          : null
      });
    }
  }

  function searchTags(options: { text: string }[], query: string) {
    query = query.toLowerCase();
    const result = options
      .filter(option => option.text.toLowerCase().indexOf(query) !== -1)
      .sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    return [
      ...result.filter(option => option.text.toLowerCase().startsWith(query)),
      ...result.filter(option => !option.text.toLowerCase().startsWith(query))
    ];
  }

  const defaultLocale = form.localizedContents[0]?.locale ?? statement.defaultLocale;
  function noteOf(locale: Locale) {
    const content = contentOf(statement, locale);
    const note = content?.removed
      ? "removed"
      : !form.localizedContents.some(kept => kept.locale === locale)
        ? "empty"
        : locale === defaultLocale && form.localizedContents.length > 1
          ? "default"
          : null;
    return note && <span className={style.localeNote}>({_(`.content_editor.note_${note}`)})</span>;
  }

  const haveSubmitPermission = props.new ? true : props.problem.permissionOfCurrentUser.includes("Modify");

  const discardButton = (
    <Popup
      trigger={<Button type="button" basic compact size="mini" content={_(".draft.discard")} />}
      content={<Button negative content={_(".draft.confirm_discard")} onClick={startAnew} />}
      on="click"
      position="bottom center"
    />
  );

  return (
    <>
      {untitledDefaultDialog.element}
      {theirs && (
        <StatementReviewDialog
          open={reviewing}
          base={base}
          mine={statement}
          theirs={theirs}
          tagName={id => props.allProblemTags.find(problemTag => problemTag.id === id)?.name ?? `#${id}`}
          onApply={onApplyReview}
          onClose={() => setReviewing(false)}
        />
      )}
      {!theirs && suggestions?.length > 0 && (
        <SuggestionReviewDialog
          open={choosing}
          locale={translation.review.locale}
          language={suggestedLanguage}
          suggestions={suggestions}
          onApply={onApplySuggestions}
          onClose={() => setChoosing(false)}
        />
      )}
      <Grid>
        <Grid.Row className={style.row}>
          <Grid.Column computer={11} tablet={10} mobile={16}>
            <Header as="h1" className={style.headerContainer + " withIcon"}>
              <Icon name="edit" className={style.icon} />
              <span className={style.headerTitle}>
                {props.new ? `${_(".header_new")}` : `${_(".header_edit", { idString })}`}
              </span>
              {props.new && (
                <Menu compact className={style.typeDropdown}>
                  <Dropdown
                    item
                    value={newProblemType}
                    options={Object.values(ProblemType).map(type => ({
                      text: _(`problem.type.${type}`),
                      value: type,
                      key: type
                    }))}
                    onChange={(e, { value }) => setNewProblemType(value as ProblemType)}
                  />
                </Menu>
              )}
              <Popup
                trigger={
                  <Button
                    className={style.backButton}
                    disabled={pendingSubmit}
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
                primary
                disabled={!haveSubmitPermission}
                loading={pendingSubmit}
                onClick={() => onSubmit(statement)}
              >
                {haveSubmitPermission ? _(".submit") : _(".no_submit_permission")}
              </Button>
            </Header>
            {theirs && (
              <Message warning>
                <p>{_(".review.changed")}</p>
                <Button type="button" size="small" content={_(".review.open")} onClick={() => setReviewing(true)} />
              </Message>
            )}
            {!theirs && takenOver && modified && <Message info content={_(`.${takenOver}.applied`)} />}
            {attempt && !pendingSubmit && (
              <Message warning>
                <p>{_(".unconfirmed.attempt")}</p>
                <Popup
                  trigger={<Button type="button" size="small" content={_(".unconfirmed.forget")} />}
                  content={
                    <>
                      <p>{_(".unconfirmed.forget_risk")}</p>
                      <Button
                        type="button"
                        negative
                        content={_(".unconfirmed.confirm_forget")}
                        onClick={() => setAttempt(null)}
                      />
                    </>
                  }
                  on="click"
                  position="bottom left"
                />
              </Message>
            )}
            {!theirs && translation && (
              <Message
                info={!translation.failed && !!suggestions}
                warning={!suggestions}
                negative={!!translation.failed}
                onDismiss={() => setTranslation(null)}
              >
                <p role="status">
                  {translation.loading
                    ? _(".suggestions.loading")
                    : translation.failed
                      ? _(".suggestions.failed", { message: translation.failed })
                      : !suggestions
                        ? _(".suggestions.outdated")
                        : suggestions.length
                          ? _(".suggestions.available", {
                              language: suggestedLanguage,
                              count: String(suggestions.length)
                            })
                          : _(".suggestions.none")}
                </p>
                {translation.failed && props.suggestionsOf && (
                  <Button
                    type="button"
                    size="small"
                    content={_(".suggestions.retry")}
                    onClick={() => void loadSuggestions()}
                  />
                )}
                {suggestions?.length > 0 && (
                  <Button
                    type="button"
                    size="small"
                    content={_(".suggestions.open")}
                    onClick={() => setChoosing(true)}
                  />
                )}
              </Message>
            )}
            {draftStatus === "not-kept" || draftStatus === "ended" ? (
              <Message warning size="small" content={_(`.draft.${draftStatus === "ended" ? "ended" : "not_kept"}`)} />
            ) : (
              // Always there, so that nothing moves while someone types
              <div className={style.draftNotice}>
                {draftStatus ? (
                  <span title={_(".draft.rules", { days: String(DRAFT_RETENTION_DAYS) })}>
                    {_(draftStatus.restored ? ".draft.restored" : ".draft.saved", {
                      time: formatDateTime(draftStatus.savedAt)[1]
                    })}
                  </span>
                ) : (
                  _(modified ? ".draft.unsaved" : ".draft.none")
                )}
                {modified && discardButton}
              </div>
            )}
          </Grid.Column>
          <Grid.Column computer={5} tablet={6} mobile={16} className={style.desktopSampleHeader}>
            <Header icon="sticky note outline" className="withIcon" as="h1" content={_(".header_samples")} />
          </Grid.Column>
        </Grid.Row>
        <Grid.Row className={style.row}>
          <Grid.Column computer={11} tablet={10} mobile={16}>
            <Form style={{ marginBottom: "1em" }}>
              <Form.Group widths="equal">
                <Form.Input
                  label={_(".difficulty")}
                  type="number"
                  min={0}
                  max={4000}
                  step={100}
                  value={statement.difficulty}
                  onChange={(e, { value }) => setStatement(current => ({ ...current, difficulty: value }))}
                />
                <Form.Input
                  label={_(".original_problem")}
                  placeholder={_(".original_problem_placeholder")}
                  maxLength={2048}
                  value={statement.originalProblem}
                  onChange={(e, { value }) => setStatement(current => ({ ...current, originalProblem: value }))}
                />
              </Form.Group>
            </Form>
            {!props.new && (
              <AiProblemPanel
                problemId={problemId}
                problemType={props.problem.meta.type}
                unsaved={modified}
                revision={base.revision}
                onCompleted={job => void onAiCompleted(job)}
              />
            )}
            <LocalizeTab
              locales={allLocales}
              activeLocale={activeLocale}
              note={noteOf}
              item={locale => {
                const content = contentOf(statement, locale);
                return (
                  content && (
                    <ContentEditor
                      problemId={problemId}
                      statement={statement}
                      content={content}
                      isDefault={defaultLocale === locale}
                      edit={setStatement}
                    />
                  )
                );
              }}
              onSetActiveLocale={locale => {
                setActiveLocale(locale);
                setStatement(current => openLocale(current, locale));
              }}
            />
          </Grid.Column>
          <Grid.Column computer={5} tablet={6} mobile={16}>
            <Header
              icon="sticky note outline"
              className={`${style.mobileSampleHeader} withIcon`}
              as="h1"
              content={_(".header_samples")}
            />
            {statement.samples.length === 0 ? (
              <Segment placeholder textAlign="center" className={style.noSample}>
                <Button primary onClick={() => setStatement(current => addSample(current))}>
                  {_(".sample_editor.add_sample_when_empty")}
                </Button>
              </Segment>
            ) : (
              statement.samples.map((sample, sampleId) => (
                <SampleEditor
                  key={sample.uuid}
                  statement={statement}
                  sampleId={sampleId}
                  references={references}
                  edit={setStatement}
                />
              ))
            )}
            <Header icon="tag" className="withIcon" as="h1" content={_(".header_tags")} />
            <Dropdown
              search={searchTags}
              fluid
              multiple
              value={statement.tagIds}
              placeholder={_(".tags_placeholder")}
              selection
              noResultsMessage={_(".no_addable_tags")}
              onChange={(e, { value }: { value: number[] }) => {
                if (value.length <= 20) setStatement(current => ({ ...current, tagIds: value }));
              }}
              options={props.allProblemTags.map(problemTag => ({
                key: problemTag.id,
                value: problemTag.id,
                text: problemTag.name
              }))}
            />
          </Grid.Column>
        </Grid.Row>
      </Grid>
    </>
  );
};

ProblemEditPage = observer(ProblemEditPage);

const editRoute = (idType: "id" | "displayId") =>
  defineRoute(async request => {
    const id = parseInt(request.params[idType]);
    const requestedLocale: Locale = request.query["locale"] in Locale && (request.query["locale"] as Locale);
    const [problem, allProblemTags] = await Promise.all([
      fetchData(idType === "id" ? { id } : { displayId: id }),
      fetchDataAllProblemTags()
    ]);

    return (
      <ProblemEditPage
        key={uuid()}
        idType={idType}
        problem={problem}
        allProblemTags={allProblemTags}
        requestedLocale={requestedLocale}
        suggestionsOf={request.query["suggestions"]}
      />
    );
  });

export default {
  new: defineRoute(async () => {
    const allProblemTags = await fetchDataAllProblemTags();

    return <ProblemEditPage key={uuid()} new={true} allProblemTags={allProblemTags} />;
  }),
  byId: editRoute("id"),
  byDisplayId: editRoute("displayId")
};
